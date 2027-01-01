// The English text of the PR images in the review sheet: the thumbnails and the viewer (docs/board.md "PR images in the review sheet").
// Kept apart from en.ts so it stays under the file-size limit; en.ts spreads it.
// A value is a string or a plural object ({ one, other, ... }); `{name}` marks a value from `t(key, values)`.
import type { Message } from "../../shared/i18n/catalogs/en.mjs";

export const prImageMessages = {
  "review.images.title": "Images",
  "review.images.count": { one: "{count} image in the description", other: "{count} images in the description" },
  "review.images.named": "Image {n} of {count}: {caption}",
  "review.images.unnamed": "Image {n} of {count}",
  "review.images.table": "Table {n}",
  "review.images.noImage": "No image",
  "review.images.linkA11y": "Open on GitHub: {name}",
  "review.images.linkFallback": "Image on GitHub",
  "review.images.retryA11y": "Retry loading image {n}",
  "review.images.error.missing": "This image is no longer on GitHub.",
  "review.images.error.access": "Can't read this image. Check your GitHub login.",
  "review.images.error.tooLarge": "This image is too large to show here.",
  "review.images.error.notImage": "This file is not an image.",
  "review.images.error.failed": "The image did not load.",
  "review.viewer.position": "{n} of {count}",
  "review.viewer.groupPosition": "{group} · {n} of {count}",
  "review.viewer.close": "Close image",
  "review.viewer.previous": "Previous image",
  "review.viewer.next": "Next image",
  "review.viewer.zoomIn": "Zoom in",
  "review.viewer.zoomOut": "Zoom out",
  "review.viewer.fit": "Fit",
  "review.viewer.fitA11y": "Fit the image to the screen",
  "review.viewer.actualA11y": "Show the image at 100%",
} satisfies Record<string, Message>;
