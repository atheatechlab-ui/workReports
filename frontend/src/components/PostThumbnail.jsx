import { useState } from "react";
import { Film, Image as ImageIcon } from "lucide-react";
import { resolveThumbnailUrl } from "../utils/formatters";

export function PostThumbnail({
  src = "",
  alt = "Post preview",
  isReel = false,
  className = "h-full w-full object-cover",
  iconClassName = "h-5 w-5 opacity-80",
}) {
  const resolvedSrc = resolveThumbnailUrl(src);
  const [failedSrc, setFailedSrc] = useState("");
  const showImage = Boolean(resolvedSrc) && failedSrc !== resolvedSrc;

  if (showImage) {
    return (
      <img
        src={resolvedSrc}
        alt={alt}
        loading="lazy"
        onError={() => setFailedSrc(resolvedSrc)}
        className={className}
      />
    );
  }

  return (
    <div
      className={`flex h-full w-full items-center justify-center ${
        isReel
          ? "bg-gradient-to-br from-indigo-50 via-violet-50 to-slate-100 text-indigo-400"
          : "bg-gradient-to-br from-sky-50 via-slate-50 to-slate-100 text-sky-400"
      }`}
    >
      {isReel ? (
        <Film className={iconClassName} />
      ) : (
        <ImageIcon className={iconClassName} />
      )}
    </div>
  );
}
