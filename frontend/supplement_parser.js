/* Pure parser for turn supplement (steer) payloads and legacy attachment strings. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SupplementParser = api;
  }
})(typeof window !== "undefined" ? window : globalThis, () => {
  function isAttachNote(t) {
    return typeof t === "string"
      && (t.startsWith("用户附带了以下文件：")
        || t.startsWith("### 附件文件：")
        || t.startsWith("### 附件文件夹："));
  }

  function parseSupplementContent(item) {
    const atts = [];
    const textParts = [];

    const parseTextBlock = (raw) => {
      if (typeof raw !== "string") return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      if (isAttachNote(trimmed)) {
        for (const m of trimmed.matchAll(/### 附件文件：([^\r\n]+)（[^（）\r\n]*）(?=\r?\n|$)/g)) {
          if (m[1] && m[1].trim()) atts.push({ kind: "file", name: m[1].trim() });
        }
        for (const m of trimmed.matchAll(/### 附件文件夹：([^\r\n]+)/g)) {
          const fp = (m[1] || "").trim();
          if (!fp) continue;
          const segs = fp.split(/[\\/]/).filter(Boolean);
          atts.push({ kind: "folder", name: segs[segs.length - 1] || fp, path: fp });
        }
      } else {
        textParts.push(trimmed);
      }
    };

    const content = item?.content;
    if (Array.isArray(content)) {
      for (const p of content) {
        if (!p || typeof p !== "object") continue;
        if (p.type === "image_url" && p.image_url?.url) {
          atts.push({ kind: "image", name: "", preview: p.image_url.url });
        } else if (p.type === "text") {
          parseTextBlock(p.text);
        }
      }
    } else if (typeof content === "string") {
      parseTextBlock(content);
    }

    let text = textParts.join("\n").trim();
    if (!text) {
      let raw = String(item?.text || "").trim();
      const headMatch = raw.match(/^\[附件\]\s+([^\r\n]+)$/);
      if (headMatch) {
        if (!atts.length) {
          for (const nm of headMatch[1].split(/[,，、]/).map(s => s.trim()).filter(Boolean)) {
            atts.push({ kind: "file", name: nm });
          }
        }
        raw = "";
      } else {
        const tailMatch = raw.match(/\s*\[附件:\s*([^\]]+)\]$/);
        if (tailMatch) {
          if (!atts.length) {
            for (const nm of tailMatch[1].split(/[,，、]/).map(s => s.trim()).filter(Boolean)) {
              atts.push({ kind: "file", name: nm });
            }
          }
          raw = raw.slice(0, tailMatch.index).trim();
        }
      }
      if (atts.length && (raw === "（附件）" || raw === "（仅附件）")) raw = "";
      text = raw;
    } else if (atts.length && (text === "（附件）" || text === "（仅附件）")) {
      text = "";
    }

    return { text, atts };
  }

  return { parseSupplementContent };
});
