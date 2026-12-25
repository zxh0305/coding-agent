import React from "react";
import { Streamdown } from "streamdown";

interface StreamMarkdownProps {
  content: string;
  isStreaming?: boolean;
  className?: string;
}

/**
 * 基于 Vercel Streamdown 的流式 Markdown 渲染器：
 * - 自动容错未闭合的 **bold** / ```code / | table |，彻底告别 80ms replaceChildren 闪烁；
 * - 强制约束表格横向滚动（overflow-x: auto），杜绝宽表格撑爆对话区或 Side Pane。
 */
export const StreamMarkdown: React.FC<StreamMarkdownProps> = React.memo(
  ({ content, isStreaming = false, className = "" }) => {
    if (!content) return null;
    return (
      <div
        className={`stream-md prose-v2 text-[14px] leading-[1.68] text-[var(--fg)] break-words max-w-full overflow-hidden ${className}`}
        data-streaming={isStreaming ? "true" : "false"}
      >
        <Streamdown isAnimating={isStreaming}>{content}</Streamdown>
      </div>
    );
  }
);

StreamMarkdown.displayName = "StreamMarkdown";
