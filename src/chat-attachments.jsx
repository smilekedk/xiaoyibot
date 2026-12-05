import React from "react";
import { FileText, Download, X } from "lucide-react";
import { attachmentUrl } from "./api";
import { formatFileSize } from "../shared/attachments.mjs";
import { extractionLabel } from "../shared/documents.mjs";

export function ChatAttachments({ files, onRemove, disabled = false }) {
  if (!files?.length) return null;
  return (
    <div
      className={`chat-attachments ${onRemove ? "draft-attachments" : "sent-attachments"}`}
      aria-label={onRemove ? "待发送附件" : "消息附件"}
    >
      {files.map((file) => (
        <div className={`attachment-item ${file.kind}`} key={file.id}>
          <a
            className="attachment-link"
            href={attachmentUrl(file.id, file.kind === "image")}
            target="_blank"
            rel="noopener noreferrer"
          >
            {file.kind === "image" ? (
              <img
                className="attachment-thumbnail"
                src={attachmentUrl(file.id, true)}
                alt={file.name}
                loading="lazy"
              />
            ) : (
              <FileText size={25} aria-hidden="true" />
            )}
            <span>
              <strong title={file.name}>{file.name}</strong>
              <small>{formatFileSize(file.size)}</small>
              {file.extraction && (
                <small
                  className={`extraction-status extraction-${file.extraction.status}`}
                  title={file.extraction.warnings?.join("\n")}
                >
                  {extractionLabel(file.extraction)}
                </small>
              )}
            </span>
          </a>
          {onRemove ? (
            <button
              type="button"
              className="icon-button"
              aria-label={`移除附件 ${file.name}`}
              disabled={disabled}
              onClick={() => onRemove(file)}
            >
              <X size={15} />
            </button>
          ) : (
            <a
              className="icon-button"
              href={attachmentUrl(file.id)}
              aria-label={`下载附件 ${file.name}`}
            >
              <Download size={15} />
            </a>
          )}
        </div>
      ))}
    </div>
  );
}
