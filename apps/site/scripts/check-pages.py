"""Check first-party URLs in the exported HTML/CSS as mounted on GitHub Pages."""
from html.parser import HTMLParser
from pathlib import Path
import re
import sys
from urllib.parse import unquote, urljoin, urlsplit

root = Path(sys.argv[1])
origin = sys.argv[2].rstrip('/')
base = sys.argv[3].rstrip('/') + '/'
css_urls = re.compile(r'''url\(\s*["']?([^\s"')]+)["']?\s*\)''')


class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []
        self.ids = set()

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key in {'src', 'href', 'data-atlas'} and value:
                self.urls.append(value)
            elif key == 'id' and value:
                self.ids.add(value)
            elif key == 'style' and value:
                self.urls.extend(css_urls.findall(value))


if not (root / 'index.html').is_file():
    sys.exit('Missing exported homepage')

errors = []
anchors = {}
references = []
for page in sorted(root.rglob('*')):
    if page.suffix not in {'.html', '.css'}:
        continue
    source = page.relative_to(root).as_posix()
    if page.suffix == '.html':
        parser = Links()
        parser.feed(page.read_text())
        anchors[page] = parser.ids
        urls = parser.urls
    else:
        urls = css_urls.findall(page.read_text())
    for href in urls:
        url = urlsplit(urljoin(origin + base + source, href))
        if url.scheme not in {'http', 'https'} or url.netloc != urlsplit(origin).netloc:
            continue
        path = unquote(url.path)
        if not path.startswith(base):
            errors.append(f'{source}: {href} escapes site prefix {base}')
            continue
        target = root / path[len(base):]
        if target.is_dir():
            target /= 'index.html'
        if not target.is_file():
            errors.append(f'{source}: missing asset or page: {href}')
        elif url.fragment and target.suffix == '.html':
            references.append((source, href, target, unquote(url.fragment)))

for source, href, target, fragment in references:
    if fragment not in anchors[target]:
        errors.append(f'{source}: missing anchor: {href}')

if errors:
    sys.exit('\n'.join(errors))
print(f'Exported HTML and CSS links resolve under {origin}{base}')
