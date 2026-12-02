import { getClientPreviewPath, getClientPreviewUrl } from "../api/api";

export async function copyClientReportLink(token) {
  const url = getClientPreviewUrl(token);
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(url);
    return url;
  }
  const textarea = document.createElement("textarea");
  textarea.value = url;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "absolute";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  document.body.removeChild(textarea);
  return url;
}

export function openClientPreviewTab(token) {
  const path = getClientPreviewPath(token);
  window.open(path, "_blank", "noopener,noreferrer");
}
