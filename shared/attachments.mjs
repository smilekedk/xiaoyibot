export const MAX_ATTACHMENTS = 6;
export const MAX_FILE_BYTES = 10_000_000;
export const MAX_IMAGE_BYTES = 5_000_000;
export const MAX_MESSAGE_BYTES = 20_000_000;
export const formatFileSize = (size) =>
  size >= 1_000_000
    ? `${(size / 1_000_000).toFixed(1)} MB`
    : size >= 1000
      ? `${Math.ceil(size / 1000)} KB`
      : `${size} B`;
