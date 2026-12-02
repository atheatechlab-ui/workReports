import { Calendar, ExternalLink, Film, Image as ImageIcon } from "lucide-react";
import {
  decodeDisplayText,
  formatDate,
  formatMetric,
} from "../utils/formatters";
import { PostThumbnail } from "./PostThumbnail";

function MetricCell({ label, value, reason }) {
  const isAvailable = typeof value === "number";
  return (
    <div
      title={!isAvailable ? reason || "Unavailable" : undefined}
      className="rounded-md bg-slate-50 px-2 py-1.5 text-center"
    >
      <p className="text-[10px] font-medium text-slate-400">{label}</p>
      <p
        className={`text-xs font-bold tabular-nums ${
          isAvailable ? "text-slate-900" : "text-slate-400"
        }`}
      >
        {formatMetric(value)}
      </p>
    </div>
  );
}

export function ClientPostCard({ entry }) {
  const isReel = entry.category === "Reel";
  const postLink = entry.postUrl || entry.url;
  const platformLabel = entry.platform || "Instagram";
  const titleText =
    decodeDisplayText(entry.caption || entry.deliverable) ||
    "Social Deliverable";
  const details = entry.metricDetails || {};

  return (
    <article className="flex flex-col overflow-hidden rounded-xl border border-slate-200/90 bg-white shadow-xs transition-shadow hover:shadow-md">
      {/* Compact Thumbnail / Preview Area */}
      <div className="relative h-32 w-full shrink-0 overflow-hidden bg-slate-100">
        <PostThumbnail
          src={entry.thumbnail}
          postUrl={postLink}
          alt={titleText}
          isReel={isReel}
          iconClassName="h-8 w-8 opacity-80"
        />

        {/* Top-left Platform & Post Type Pills */}
        <div className="absolute top-2 left-2 flex items-center gap-1.5">
          <span className="rounded-md bg-slate-900/80 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur-xs">
            {platformLabel}
          </span>
          <span
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-semibold backdrop-blur-xs ${
              isReel
                ? "bg-violet-600/90 text-white"
                : "bg-sky-600/90 text-white"
            }`}
          >
            {isReel ? (
              <Film className="h-2.5 w-2.5" />
            ) : (
              <ImageIcon className="h-2.5 w-2.5" />
            )}
            {entry.category || "Post"}
          </span>
        </div>

        {/* Top-right External Link */}
        {postLink ? (
          <a
            href={postLink}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open original post"
            title="Open original post"
            className="absolute top-2 right-2 flex h-7 w-7 items-center justify-center rounded-lg bg-white/90 text-slate-700 shadow-xs backdrop-blur-xs transition-colors hover:bg-white hover:text-indigo-600"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        ) : null}
      </div>

      {/* Compact Content & Metrics */}
      <div className="flex flex-1 flex-col justify-between p-3.5">
        <div>
          <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500">
            <span className="truncate font-semibold text-slate-700">
              {entry.page || platformLabel}
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 tabular-nums">
              <Calendar className="h-3 w-3 text-slate-400" />
              {formatDate(entry.date)}
            </span>
          </div>

          <p
            title={titleText}
            className="mt-1.5 line-clamp-2 text-xs leading-snug font-semibold text-slate-900"
          >
            {titleText}
          </p>
        </div>

        {/* 4-Column Compact Metrics Grid (unavailable strictly rendered as "—") */}
        <div className="mt-3 grid grid-cols-4 gap-1.5">
          <MetricCell
            label="Views"
            value={entry.views}
            reason={details.views?.reason}
          />
          <MetricCell
            label="Likes"
            value={entry.likes}
            reason={details.likes?.reason}
          />
          <MetricCell
            label="Comments"
            value={entry.comments}
            reason={details.comments?.reason}
          />
          <MetricCell
            label="Shares"
            value={entry.shares}
            reason={details.shares?.reason}
          />
        </div>
      </div>
    </article>
  );
}
