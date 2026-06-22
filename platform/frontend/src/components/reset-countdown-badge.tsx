"use client";

import { useEffect, useState } from "react";
import type { LimitCleanupInterval } from "@/components/limit-cleanup-interval-select";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

function getTimeUntilReset(
  lastCleanup: string | null | undefined,
  cleanupInterval: LimitCleanupInterval,
): number {
  const now = Date.now();
  let nextResetMs: number;

  if (isCalendarCleanupInterval(cleanupInterval)) {
    nextResetMs = getNextCalendarResetMs(now, cleanupInterval);
  } else {
    const intervalMs = getRollingIntervalMs(cleanupInterval);
    const lastCleanupMs = lastCleanup ? new Date(lastCleanup).getTime() : now;
    nextResetMs = lastCleanupMs + intervalMs;
    if (nextResetMs <= now) {
      nextResetMs = now + intervalMs;
    }
  }

  return Math.max(0, nextResetMs - now);
}

function formatCountdown(ms: number): string {
  if (ms <= 0) return "now";

  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 && days === 0) parts.push(`${minutes}m`);

  return parts.length > 0 ? parts.join(" ") : "<1m";
}

function getRollingIntervalMs(interval: string): number {
  switch (interval) {
    case "1h":
      return 60 * 60 * 1000;
    case "12h":
      return 12 * 60 * 60 * 1000;
    case "24h":
      return 24 * 60 * 60 * 1000;
    case "1w":
      return 7 * 24 * 60 * 60 * 1000;
    case "1m":
      return 30 * 24 * 60 * 60 * 1000;
    default:
      return 30 * 24 * 60 * 60 * 1000;
  }
}

function isCalendarCleanupInterval(
  interval: string,
): interval is
  | "calendar_day"
  | "calendar_week_sunday"
  | "calendar_week_monday"
  | "calendar_month" {
  return interval.startsWith("calendar_");
}

function getNextCalendarResetMs(
  nowMs: number,
  interval:
    | "calendar_day"
    | "calendar_week_sunday"
    | "calendar_week_monday"
    | "calendar_month",
): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);

  switch (interval) {
    case "calendar_day":
      d.setDate(d.getDate() + 1);
      break;
    case "calendar_week_sunday": {
      const daysUntilSunday = (7 - d.getDay()) % 7 || 7;
      d.setDate(d.getDate() + daysUntilSunday);
      break;
    }
    case "calendar_week_monday": {
      const daysUntilMonday = (8 - d.getDay()) % 7 || 7;
      d.setDate(d.getDate() + daysUntilMonday);
      break;
    }
    case "calendar_month":
      d.setMonth(d.getMonth() + 1, 1);
      break;
  }

  return d.getTime();
}

function getVariant(ms: number): "default" | "secondary" | "outline" | "destructive" {
  const hoursLeft = ms / (1000 * 60 * 60);
  if (hoursLeft < 1) return "destructive";
  if (hoursLeft < 24) return "secondary";
  return "outline";
}

function getVariantClass(ms: number): string {
  const hoursLeft = ms / (1000 * 60 * 60);
  if (hoursLeft < 1) {
    return "bg-red-50 text-red-700 border-red-200 dark:bg-red-950 dark:text-red-300 dark:border-red-800";
  }
  if (hoursLeft < 24) {
    return "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800";
  }
  return "";
}

type ResetCountdownBadgeProps = {
  lastCleanup: string | null | undefined;
  cleanupInterval: LimitCleanupInterval;
};

export function ResetCountdownBadge({
  lastCleanup,
  cleanupInterval,
}: ResetCountdownBadgeProps) {
  const [countdownMs, setCountdownMs] = useState(() =>
    getTimeUntilReset(lastCleanup, cleanupInterval),
  );

  useEffect(() => {
    const id = setInterval(() => {
      setCountdownMs(getTimeUntilReset(lastCleanup, cleanupInterval));
    }, 60_000);
    return () => clearInterval(id);
  }, [lastCleanup, cleanupInterval]);

  const text = formatCountdown(countdownMs);
  const variant = getVariant(countdownMs);
  const extraClass = getVariantClass(countdownMs);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge
          variant={variant}
          className={`text-xs ${extraClass}`}
          data-testid="reset-countdown-badge"
        >
          {text}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>
        <p>Resets in {text}</p>
      </TooltipContent>
    </Tooltip>
  );
}
