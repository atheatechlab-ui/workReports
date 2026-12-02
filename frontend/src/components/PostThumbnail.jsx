import { useCallback, useState } from "react";
import { Film, Image as ImageIcon } from "lucide-react";
import { resolveThumbnailUrl } from "../utils/formatters";

export function PostThumbnail({
  src = "",
  postUrl = "",
  alt = "Post preview",
  isReel = false,
  className = "h-full w-full object-cover",
  iconClassName = "h-5 w-5 opacity-80",
}) {
  const resolvedSrc = resolveThumbnailUrl(src, postUrl);
  const [loadedSrc, setLoadedSrc] = useState("");
  const [failedSrc, setFailedSrc] = useState("");

  const shouldAttemptLoad = Boolean(resolvedSrc) && failedSrc !== resolvedSrc;
  const isLoaded = shouldAttemptLoad && loadedSrc === resolvedSrc;

  const handleImgRef = useCallback(
    (node) => {
      if (node && resolvedSrc && node.complete) {
        if (node.naturalWidth > 0) {
          setLoadedSrc(resolvedSrc);
        } else {
          setFailedSrc(resolvedSrc);
        }
      }
    },
    [resolvedSrc]
  );

  return (
    <div className="relative h-full w-full">
      {!isLoaded ? (
        <div
          data-testid="post-thumbnail-placeholder"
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
      ) : null}

      {shouldAttemptLoad ? (
        <img
          ref={handleImgRef}
          src={resolvedSrc}
          alt={alt}
          loading="lazy"
          decoding="async"
          onLoad={(e) => {
            if (e.currentTarget.naturalWidth > 0) {
              setLoadedSrc(resolvedSrc);
            } else {
              setFailedSrc(resolvedSrc);
            }
          }}
          onError={() => setFailedSrc(resolvedSrc)}
          className={`absolute inset-0 ${className} transition-opacity duration-150 ${
            isLoaded ? "opacity-100" : "opacity-0"
          }`}
        />
      ) : null}
    </div>
  );
}
