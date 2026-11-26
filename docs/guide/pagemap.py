"""
docs/guide/pagemap.py - helper for build.mjs: finds which PDF page each heading landed on.

Every heading carries an invisible marker like @@h12@@; we extract each page's text with pypdf
and record the first page where each marker appears. Output is JSON on stdout.
Usage: python pagemap.py file.pdf [--count]
"""
import json
import re
import sys

from pypdf import PdfReader

reader = PdfReader(sys.argv[1])
if "--count" in sys.argv:
    print(json.dumps({"pages": len(reader.pages)}))
    sys.exit(0)

pages = {}
for number, page in enumerate(reader.pages, start=1):
    text = (page.extract_text() or "").replace("\n", "").replace(" ", "")
    for marker in re.findall(r"@@(h\d+)@@", text):
        pages.setdefault(marker, number)
print(json.dumps(pages))
