#!/usr/bin/env python3
"""The wordmark: the four-shape logo and 'Open Meetings' in Bricolage Grotesque
700, on a transparent background, for the top of the README. Matches the header
on openmeetings.ai (src/components/SiteChrome.tsx in openmeetings-web).

Run from anywhere: python3 media/wordmark.py. Writes media/wordmark-light.svg
(ink) and media/wordmark-dark.svg (paper). The font is embedded so it renders
the same anywhere: media/fonts/bricolage-grotesque-700-wordmark.woff2 is a
Google Fonts subset holding only the letters of "Open Meetings" (OFL license).
Changing the text means fetching a new subset:
https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@96,700&text=...
"""
import base64, os

HERE = os.path.dirname(os.path.abspath(__file__))
FONT = os.path.join(HERE, 'fonts', 'bricolage-grotesque-700-wordmark.woff2')

W, H = 514, 120
LOGO = 72


def svg(fill):
    font = base64.b64encode(open(FONT, 'rb').read()).decode()
    s = LOGO / 256
    x_text = 24 + LOGO + 22
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
<defs><style>@font-face{{font-family:'Bricolage Grotesque';font-weight:700;src:url(data:font/woff2;base64,{font}) format('woff2');}}</style></defs>
<g transform="translate(24,{(H - LOGO) / 2}) scale({s})"><circle cx="64" cy="64" r="56" fill="#D97757"/><rect x="136" y="8" width="112" height="112" rx="6" fill="#7B68EE"/><rect x="8" y="136" width="112" height="112" rx="6" fill="#E95678"/><circle cx="192" cy="192" r="56" fill="#45D4CF"/></g>
<text x="{x_text}" y="{H / 2 + 20}" font-family="'Bricolage Grotesque', Inter, system-ui, sans-serif" font-size="60" font-weight="700" letter-spacing="-1.8" fill="{fill}">Open Meetings</text>
</svg>
'''


if __name__ == '__main__':
    for name, fill in [('light', '#111114'), ('dark', '#F6F5F1')]:
        with open(os.path.join(HERE, f'wordmark-{name}.svg'), 'w') as f:
            f.write(svg(fill))
    print('ok')
