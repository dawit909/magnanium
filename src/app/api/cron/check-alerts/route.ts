import { NextRequest, NextResponse } from "next/server";
import {
  getAllSubscribedArtistIds,
  getArtistSubscribers,
  getUser,
  createUnsubscribeToken,
  SUB_KEYS,
} from "@/lib/subscriptions";
import { getPersonReleases } from "@/lib/tmdb";
import { sendReleaseAlertEmail } from "@/lib/email";
import { getDateWindowBoundaries, filterReleases } from "@/lib/feed-filter";
import { extractFeedOptions } from "@/lib/feed-options";
import { getRequestSiteUrl } from "@/lib/api-response";
import { APP_CONFIG, AUTH_CONFIG } from "@/lib/constants";
import { mapConcurrent } from "@/lib/async";
import { kv } from "@/lib/kv";
import { createPersonSlug } from "@/lib/slug";
import {
  isUtcSaturday,
  isUtcFirstSaturdayOfMonth,
  getUtcYearMonth,
} from "@/lib/date";
import { FormattedRelease, AlertTimingWindow } from "@/types/tmdb";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60; // 60s timeout for cron on Vercel

export async function GET(request: NextRequest) {
  const startTime = Date.now();

  // Validate CRON_SECRET if configured
  const authHeader = request.headers.get("authorization");
  if (process.env.CRON_SECRET && authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const siteUrl = getRequestSiteUrl(request, APP_CONFIG.DEFAULT_SITE_URL, {
    preferCanonical: true,
  });
  const dryRun = request.nextUrl.searchParams.get("dryRun") === "true";
  const force = request.nextUrl.searchParams.get("force") === "true";

  try {
    const cronDate = new Date();
    const currentMonthKey = getUtcYearMonth(cronDate);
    const artistIds = await getAllSubscribedArtistIds();
    const boundaries = getDateWindowBoundaries();
    const { nowStr, sevenDaysFromNowStr, thirtyDaysFromNowStr } = boundaries;

    let emailsSent = 0;
    let releasesNotified = 0;
    const pendingDigests: Array<{
      email: string;
      artist: string;
      frequency: string;
      alertTiming: string;
      releaseCount: number;
      sampleTitles: string[];
    }> = [];

    // Process artists with bounded concurrency of 6 to prevent serverless timeouts
    await mapConcurrent(artistIds, 6, async (personId) => {
      try {
        const subscriberEmails = await getArtistSubscribers(personId);
        if (!subscriberEmails || subscriberEmails.length === 0) {
          return;
        }

        // Cache raw releases per country for this artist during this cron run
        const countryReleasesCache = new Map<
          string,
          { personName: string; releases: FormattedRelease[]; profilePath?: string | null }
        >();

        for (const email of subscriberEmails) {
          try {
            const user = await getUser(email);
            if (!user || !user.artists[String(personId)]) {
              continue;
            }

            const subInfo = user.artists[String(personId)];
            const frequency = subInfo.frequency || "instant";

            // For weekly / monthly frequency digests, verify sending window schedule (unless forced)
            if (!force) {
              if (frequency === "weekly") {
                // Weekly digests are delivered on Saturdays (08:00 UTC)
                if (!isUtcSaturday(cronDate)) {
                  continue;
                }
                const weeklyKey = SUB_KEYS.digestSent("weekly", email, personId);
                const alreadySentWeekly = await kv.get<number>(weeklyKey);
                if (alreadySentWeekly) {
                  continue; // Already dispatched this Saturday
                }
              } else if (frequency === "monthly") {
                // Monthly digests are delivered on the first Saturday of the month (08:00 UTC)
                // Anchored to calendar month so schedule never slips or drifts over time
                if (!isUtcFirstSaturdayOfMonth(cronDate)) {
                  continue;
                }
                const monthlyKey = SUB_KEYS.digestSent(`monthly:${currentMonthKey}`, email, personId);
                const alreadySentMonthly = await kv.get<number>(monthlyKey);
                if (alreadySentMonthly) {
                  continue; // Already dispatched for this calendar month
                }
              }
            }

            const country = (subInfo.country || "US").toUpperCase();

            let countryData = countryReleasesCache.get(country);
            if (!countryData) {
              const fetched = await getPersonReleases({
                personId,
                country,
                roles: ["all"],
                types: ["cinema", "home", "tv", "premiere"],
                excludeShorts: false,
                excludeReReleases: false,
                excludeUncredited: false,
                window: "all",
                alert: "announced",
              });
              countryData = {
                personName: fetched.personName,
                releases: fetched.releases,
                profilePath: fetched.profilePath,
              };
              countryReleasesCache.set(country, countryData);
            }

            const { personName, releases } = countryData;
            if (!releases || releases.length === 0) {
              continue;
            }

            const slug = createPersonSlug(personId, personName);
            const artistUrl = `${siteUrl}/${slug}`;
            const manageUrl = `${siteUrl}/feeds`;

            // Apply subscriber RSS filtering options
            const feedOpts = extractFeedOptions(subInfo, country);
            const subscriberFilterOptions = {
              ...feedOpts,
              alert: "announced" as AlertTimingWindow, // keep valid date window for fine-grained timing checks below
              window: "all" as const,
            };

            const filteredCandidateReleases = filterReleases(releases, subscriberFilterOptions);

            const alertTiming = subInfo.alert || "announced";
            // Date subscriber followed this artist. Never alert on past releases prior to subscription date.
            const subscribedDateStr = subInfo.subscribedAt
              ? new Date(subInfo.subscribedAt).toISOString().split("T")[0]
              : boundaries.nowStr;

            const matchingReleases: FormattedRelease[] = [];

            for (const rel of filteredCandidateReleases) {
              const d = rel.releaseDate;
              if (!d) continue;

              let matchesTiming = false;

              if (alertTiming === "when_released") {
                // Must be released recently within the frequency window (2 days for instant, 7 days for weekly, 30 days for monthly)
                // and must NOT be older than when the user subscribed.
                const recentWindowStart =
                  frequency === "weekly"
                    ? boundaries.sevenDaysAgoStr
                    : frequency === "monthly"
                    ? boundaries.thirtyDaysAgoStr
                    : boundaries.twoDaysAgoStr;

                const minAllowedDate =
                  subscribedDateStr > recentWindowStart ? subscribedDateStr : recentWindowStart;

                matchesTiming = d <= boundaries.nowStr && d >= minAllowedDate;
              } else if (alertTiming === "week_before") {
                // Releasing within next 7 days
                matchesTiming = d > boundaries.nowStr && d <= boundaries.sevenDaysFromNowStr;
              } else if (alertTiming === "month_before") {
                // Releasing within next 30 days
                matchesTiming = d > boundaries.nowStr && d <= boundaries.thirtyDaysFromNowStr;
              } else {
                // "announced": all upcoming releases
                matchesTiming = d >= boundaries.nowStr;
              }

              if (!matchesTiming) continue;

              // Deduplication check: verify release hasn't already been notified to this subscriber (unless forced)
              if (!force) {
                const dedupKey = SUB_KEYS.alertSent(email, rel.id, alertTiming);
                const alreadySent = await kv.get<number>(dedupKey);
                if (alreadySent) {
                  continue;
                }
              }

              matchingReleases.push(rel);
            }

            if (matchingReleases.length > 0) {
              // Sort releases: for upcoming alerts, soonest release first; for when_released, most recent first
              matchingReleases.sort((a, b) => {
                if (alertTiming === "when_released") {
                  return (b.releaseDate || "") > (a.releaseDate || "") ? 1 : -1;
                }
                return (a.releaseDate || "") > (b.releaseDate || "") ? 1 : -1;
              });

              // Limit to max 5 items in a single digest email to keep it clean
              const alertBatch = matchingReleases.slice(0, 5);
              const unsubscribeToken = createUnsubscribeToken(email, personId);
              const unsubscribeUrl = `${siteUrl}/api/subscriptions/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`;

              if (dryRun) {
                pendingDigests.push({
                  email,
                  artist: personName,
                  frequency,
                  alertTiming,
                  releaseCount: alertBatch.length,
                  sampleTitles: alertBatch.map((r) => r.movieTitle),
                });
                emailsSent++;
                releasesNotified += alertBatch.length;
              } else {
                const result = await sendReleaseAlertEmail({
                  to: email,
                  artistName: personName,
                  releases: alertBatch,
                  artistUrl,
                  manageUrl,
                  unsubscribeUrl,
                  frequency,
                  artistProfilePath: countryData?.profilePath || subInfo?.profilePath,
                });

                if (result.success) {
                  emailsSent++;
                  releasesNotified += alertBatch.length;

                  if (frequency === "weekly") {
                    const weeklyKey = SUB_KEYS.digestSent("weekly", email, personId);
                    await kv.set(weeklyKey, 1, 6 * 86400);
                  } else if (frequency === "monthly") {
                    const monthlyKey = SUB_KEYS.digestSent(`monthly:${currentMonthKey}`, email, personId);
                    await kv.set(monthlyKey, 1, 35 * 86400);
                  }

                  // Mark deduplication keys with TTL
                  for (const rel of alertBatch) {
                    const dedupKey = SUB_KEYS.alertSent(email, rel.id, alertTiming);
                    await kv.set(dedupKey, 1, AUTH_CONFIG.ALERT_DEDUP_TTL_SECONDS);
                  }
                }
              }
            }
          } catch (subErr) {
            console.error(`Error processing alerts for subscriber ${email} on artist ${personId}:`, subErr);
          }
        }
      } catch (artistErr) {
        console.error(`Error processing artist ${personId} in alert cron:`, artistErr);
      }
    });

    return NextResponse.json({
      success: true,
      dryRun,
      force,
      processedArtists: artistIds.length,
      emailsSent,
      releasesNotified,
      pendingDigests: dryRun ? pendingDigests : undefined,
      durationMs: Date.now() - startTime,
    });
  } catch (err: any) {
    console.error("Cron check-alerts error:", err);
    return NextResponse.json(
      { error: "Internal cron error", details: err?.message },
      { status: 500 }
    );
  }
}
