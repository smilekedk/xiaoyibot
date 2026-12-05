import React from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
export default function MessageMarkdown(props) {
  return <Markdown {...props} remarkPlugins={[remarkGfm]} />;
}
