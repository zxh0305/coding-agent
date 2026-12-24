"""统一刷新 index.html 里本地 css/js 的缓存版本号（vendor/ 与外链不动）。

为什么需要：浏览器会缓存没有版本号的脚本；改完前端不刷新版本号，验证的就是旧文件。
用法: python3 bump.py <stamp>   —— 缺省用当前分钟级时间戳。"""
import re, sys, time, pathlib
idx = pathlib.Path(__file__).resolve().parent.parent / "index.html"
stamp = sys.argv[1] if len(sys.argv) > 1 else time.strftime("%Y%m%d-%H%M%S")
s = idx.read_text(encoding="utf-8")
def sub(m):
    tag, url = m.group(1), m.group(2)
    if "vendor/" in url or url.startswith("data:") or "http" in url:
        return m.group(0)
    base = re.sub(r"\?.*$", "", url)
    return f'{tag}"{base}?v={stamp}"'
s2 = re.sub(r'((?:src|href)=)"([^"?]+\.(?:css|js))(?:\?[^"]*)?"', sub, s)
idx.write_text(s2, encoding="utf-8")
print("stamp", stamp, "changed" if s2 != s else "unchanged")
