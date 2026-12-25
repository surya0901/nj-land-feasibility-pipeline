"""Walks through a whole visit in a real browser, on a desktop and on a phone, and checks every step.

    pip install playwright && playwright install chromium
    python tests/visit.py                      # --shots DIR keeps pictures, --chrome PATH uses another browser
"""
import argparse, asyncio, functools, http.server, json, math, os, re, sys, threading, time
from playwright.async_api import async_playwright

DOCS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'docs')
# a software renderer, so that it also runs on a machine without a graphics card
FLAGS = ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']
passed = failed = 0


def check(what, ok, detail=''):
    global passed, failed
    passed, failed = passed + bool(ok), failed + (not ok)
    print(('  ok    ' if ok else '  FAIL  ') + what + (f'  ({detail})' if detail != '' else ''), flush=True)


class Page:
    """A visitor with one tab."""

    def __init__(self, page, base, shots):
        self.p, self.base, self.shots = page, base, shots
        self.errors = []
        page.on('pageerror', lambda e: self.errors.append(str(e)))

    async def go(self, address='', ready=True):
        await self.p.goto('about:blank')
        await self.p.goto(self.base + 'explore/' + address)
        if ready:
            await self.settled()

    async def settled(self):
        await self.p.wait_for_function("window.lab?.state.result && !document.body.matches('.asking,.loading')", timeout=60000)

    async def js(self, code, arg=None):
        return await self.p.evaluate(code, arg)

    async def text(self, sel):
        return ' '.join((await self.p.inner_text(sel)).split())

    async def count(self):
        m = re.match(r'([\d,]+) of ([\d,]+)', await self.text('#count'))
        return tuple(int(v.replace(',', '')) for v in m.groups()) if m else None

    async def shot(self, name):
        if self.shots:
            await asyncio.sleep(1.2)
            await self.p.screenshot(path=os.path.join(self.shots, name + '.png'))

    async def least(self, v):
        await self.js("v => { const d = document.getElementById('dial'); d.value = v; d.dispatchEvent(new Event('input', { bubbles: true })) }", v)

    async def rest(self):
        """Until the map stands still and its parcels are there."""
        await self.p.wait_for_function("""() => { const v = JSON.stringify(lab.map.view), s = v === window.__v; window.__v = v;
            return s && ![...lab.map.sheets.values()].some((q) => !q.land) }""", polling=250, timeout=30000)

    async def middle_of(self, how):
        """Screen position of a parcel in the area that `how` picks, away from the panels."""
        return await self.js("""async (how) => {
            const { table: t, result: r } = lab.state, m = lab.map, f = new Function('share', 'covered', 'return ' + how);
            for (let i = 0; i < t.pin.length; i++) {
              if (!r.inside[i] || !f(t.share[i], t.covered[i])) continue;
              const p = await lab.ask('parcel', { leaf: t.leaf[i], row: t.row[i] });
              const [x, y] = m.toScreen((p.box[0] + p.box[2]) / 2, (p.box[1] + p.box[3]) / 2);
              if (x < m.pad.left + 60 || x > m.width - m.pad.right - 60 || y < m.pad.top + 60 || y > m.height - m.pad.bottom - 40) continue;
              const hit = await lab.ask('at', { x: m.toLand(x, y)[0], y: m.toLand(x, y)[1] });
              if (hit?.pin === p.pin) return { x, y, pin: p.pin, share: t.share[i], area: p.area, covered: p.covered };
            } }""", how)


async def loop(move, down, up, cx, cy, rx, ry, turns=1.03, n=36):
    at = lambda i: (cx + rx * math.cos(i / n * 2 * math.pi * turns), cy + ry * math.sin(i / n * 2 * math.pi * turns))
    await down(*at(0))
    for i in range(1, n + 1):
        await move(*at(i))
    await up()


async def desktop(browser, base, shots):
    print('Desktop, 1440 by 900')
    c = await browser.new_context(viewport={'width': 1440, 'height': 900})
    await c.grant_permissions(['clipboard-read', 'clipboard-write'])
    v = Page(await c.new_page(), base, shots)
    p = v.p

    t = time.time()
    await v.go()
    first, took = await v.count(), time.time() - t
    check('opens with an area and an answer', first and first[0] > 50, f'{first[0]} of {first[1]} parcels after {took:.1f} s')
    check('the question can be read', 'Which parcels in this area have at least 25% mapped flood overlap?' == await v.text('h1'))
    await v.rest()
    await v.shot('desktop-1-open')

    await v.least(80)
    high = await v.count()
    check('a higher threshold leaves fewer parcels', high[0] < first[0] and high[1] == first[1], f'25%: {first[0]}, 80%: {high[0]}')
    direct = await v.js('() => { const { table: t, result: r } = lab.state; return [...t.share].filter((s, i) => r.inside[i] && s >= .8).length }')
    check('the count is the number of parcels at or above it', direct == high[0])
    await p.focus('#dial')
    await p.keyboard.press('ArrowLeft')
    check('arrow keys move the threshold', await v.text('#least') == '79%')
    await asyncio.sleep(.4)
    check('the address follows', '&t=79&' in p.url)
    await v.least(25)

    await p.click('#areas button:has-text("Hamilton")')
    await v.settled()
    second = await v.count()
    check('another preset gives another answer', second and second != first, f'{second[0]} of {second[1]}')
    await p.go_back()
    await v.settled()
    check('the back button returns to the first area', await v.count() == first)
    await p.click('#areas button:has-text("Both counties")')
    await v.settled()
    every = await v.count()
    check('both counties hold all 370,205 parcels', every[1] == 370205, f'{every[0]} at 25% or more')
    await v.rest()
    await v.shot('desktop-2-both')

    await p.click('#areas button:has-text("South River")')
    await v.settled()
    await v.rest()
    await p.click('#draw')
    check('drawing explains itself', 'Draw a loop' in await v.text('#pen'))
    await loop(p.mouse.move, lambda x, y: go_down(p, x, y), p.mouse.up, 900, 470, 230, 170)
    await v.settled()
    own = await v.count()
    check('a loop drawn in one go becomes the area', own and own != first and await v.js('lab.state.area.name') == 'Your area', f'{own[0]} of {own[1]}')
    await v.rest()
    await v.shot('desktop-3-drawn')

    await p.click('#draw')
    for x, y in [(700, 300), (1100, 300), (1100, 600), (700, 600)]:
        await p.mouse.click(x, y)
        await asyncio.sleep(.35)
    await p.mouse.click(702, 302)
    await v.settled()
    box = await v.count()
    check('corner by corner works too', box and await v.js('lab.state.area.points.length') == 4, f'{box[0]} of {box[1]}')

    good = p.url
    await p.click('#draw')
    for x, y in [(700, 300), (1100, 600), (1100, 300), (700, 600)]:
        await p.mouse.click(x, y)
        await asyncio.sleep(.35)
    await p.mouse.click(700, 300)
    await p.wait_for_selector('#notice:not([hidden])')
    check('a line that crosses itself is refused with the reason', 'crosses itself' in await v.text('#notice'), await v.text('#notice span'))
    check('and does not replace the link', p.url == good)
    await v.shot('desktop-4-crossed')
    await p.click('#notice button')
    await p.keyboard.press('Escape')
    check('Escape brings the last good area back', await v.count() == box)

    await p.click('#areas button:has-text("South River")')
    await v.settled()
    await v.rest()
    spot = await v.middle_of('share > .3 && share < .8 && covered > 3000')
    await p.mouse.click(spot['x'], spot['y'])
    await p.wait_for_selector('#card:not([hidden])')
    calc = await v.text('#sum .calc')
    a, b, s = re.match(r'([\d,.]+) ÷ ([\d,]+) = ([\d.]+)%', calc).groups()
    a, b = (float(q.replace(',', '')) for q in (a, b))
    check('a click opens the parcel', spot['pin'] in await v.text('#source'), await v.text('#card h2'))
    check('the calculation adds up', abs(a / b * 100 - float(s)) < .11 and abs(a - spot['covered']) < 1, calc)
    source, version = await v.text('#source'), await v.js('lab.state.version')
    check('the source data are named', all(q in source for q in ('NJ Office of GIS', 'FEMA', version)))
    await v.rest()
    await v.shot('desktop-5-parcel')

    await p.click('#copy')
    link = await p.evaluate('navigator.clipboard.readText()')
    await v.least(40)
    here = await v.count()
    await p.click('#copy')
    link = await p.evaluate('navigator.clipboard.readText()')
    points = await v.js('lab.state.area.points')
    other = Page(await c.new_page(), base, shots)
    await other.p.goto(link)
    await other.settled()
    await other.p.wait_for_selector('#card:not([hidden])')
    check('a copied link gives the same answer in a new tab', await other.count() == here, f'{here[0]} of {here[1]}, {len(link)} characters')
    check('with the same boundary, threshold, data and parcel', await other.js('lab.state.area.points') == points and await other.text('#least') == '40%'
          and await other.js('lab.state.version') == await v.js('lab.state.version') and spot['pin'] in await other.text('#source'))
    await other.p.close()
    await p.keyboard.press('Escape')
    check('Escape closes the parcel', await p.is_hidden('#card'))

    dry = await v.js("""async () => { const m = lab.map; for (let y = 500; y < 850; y += 23) for (let x = 420; x < 700; x += 23) {
        const q = m.toLand(x, y), h = await lab.ask('at', { x: q[0], y: q[1] }); if (h && !h.covered) return [x, y] } }""")
    await p.mouse.click(*dry)
    await p.wait_for_selector('#card:not([hidden])')
    check('a parcel without flood zone says so', 'No mapped flood zone' in await v.text('#share'))
    await p.click('#close')

    old = link.replace(await v.js('lab.state.version'), '0badc0de')
    await v.go(old[old.index('#'):], ready=False)
    await p.wait_for_selector('#notice:not([hidden])')
    check('a link to data that are gone explains why', '0badc0de' in await v.text('#notice') and 'no longer' in await v.text('#notice'), await v.text('#notice span'))
    check('and shows no number', await v.text('#count') == '')
    await v.shot('desktop-6-gone')
    await p.click('#notice button')
    await v.settled()
    check('the same question can be asked of the current data', await v.count() == here)

    cut = link[:link.index('&b=') + 30]
    await v.go(cut[cut.index('#'):])
    check('a link that was cut off is noticed', 'damaged' in await v.text('#notice') and await v.count() is not None, await v.text('#notice span'))
    await v.go(link[link.index('#'):].replace('&t=40', '&t=400'))
    check('so is an impossible threshold', 'not a number from 1 to 100' in await v.text('#notice'))

    await v.go()
    await ask(v, '[[-900000, 2000000], [-800000, 2000000], [-800000, 2100000]]')
    check('an area off the map says what the map covers', 'only covers Mercer and Middlesex' in await v.text('#notice'), await v.text('#count'))
    await p.click('#notice button')
    await v.settled()
    check('with a way back', await v.count() is not None and await v.count() == (await v.count()))
    best = await v.js("""async () => { const m = lab.map; const { table: t, manifest } = lab.state;
        for (const l of manifest.leaves) { const [a, b, c, d] = l.box, x = (a + c) / 2, y = (b + d) / 2, q = 6000, pts = [[x - q, y - q], [x + q, y - q], [x + q, y + q], [x - q, y + q]].map((p) => p.map(Math.round));
          const r = await lab.ask('query', { points: pts }); if (r.shares.length && r.shares.at(-1) < .5 && r.shares.at(-1) > .05) return pts } }""")
    await ask(v, json.dumps(best), 100)
    said = await v.text('#notice')
    check('no parcel reaches the threshold: it says what the highest is', 'None reaches 100%. The highest here is' in said, said)
    await v.shot('desktop-7-empty')
    await p.click('#notice button')
    n = await v.count()
    check('and one click sets it there', n[0] >= 1, f'{n[0]} of {n[1]}')
    nothing = await v.js("""async () => { const { manifest } = lab.state;
        for (const l of manifest.leaves) { const [a, b, c, d] = l.box, x = (a + c) / 2, y = (b + d) / 2, q = 3000, pts = [[x - q, y - q], [x + q, y - q], [x + q, y + q], [x - q, y + q]].map((p) => p.map(Math.round));
          const r = await lab.ask('query', { points: pts }); if (r.parcels > 3 && !r.shares.length) return pts } }""")
    await ask(v, json.dumps(nothing))
    check('an area without any flood zone says so', 'None of these parcels is in a mapped flood zone' in await v.text('#notice'), await v.text('#count'))

    await v.go()
    await p.route('**/leaf/*', lambda r: r.abort())
    await p.click('#areas button:has-text("Woodbridge")')
    await p.wait_for_selector('#notice:not([hidden])')
    check('a lost connection is told apart from an empty answer', 'did not load' in await v.text('#notice') and await v.text('#count') == '', await v.text('#notice'))
    await p.unroute('**/leaf/*')
    await p.click('#notice button')
    await v.settled()
    check('and trying again works', await v.count() is not None)

    async def slowly(r):
        await asyncio.sleep(1.5)
        await r.continue_()
    await p.route('**/leaf/*', slowly)
    await p.click('#areas button:has-text("Spotswood")')
    try:
        await p.wait_for_function("document.getElementById('count').innerText.includes('loading the parcels on your line') && !document.getElementById('progress').hidden", timeout=5000)
        said = True
    except Exception:
        said = False
    check('while pieces of the map load, it says so', said, await v.text('#count'))
    await v.settled()
    await p.unroute('**/leaf/*')
    check('no script errors', not v.errors, '; '.join(v.errors)[:300])
    await c.close()


async def go_down(p, x, y):
    await p.mouse.move(x, y)
    await p.mouse.down()


async def ask(v, points, least=25):
    """Opens a link to a boundary given in the numbers of the dataset."""
    hash_ = await v.js("""async ([points, t]) => { const { writeLink } = await import('./link.js'), o = lab.state.manifest.origin;
        return writeLink({ version: lab.state.version, least: t, points: points.map(([x, y]) => [x + o[0] * 10, y + o[1] * 10]) }) }""", [json.loads(points), least])
    await v.go(hash_)


async def phone(browser, base, shots):
    print('Phone, 390 by 844')
    c = await browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, has_touch=True, is_mobile=True)
    v = Page(await c.new_page(), base, shots)
    p = v.p
    await v.go()
    first = await v.count()
    check('opens with an area and an answer', first and first[0] > 50, f'{first[0]} of {first[1]}')
    await v.rest()
    await v.shot('phone-1-open')
    check('nothing is wider than the screen', await v.js('document.documentElement.scrollWidth <= innerWidth'))
    low = await v.js("""() => [...document.querySelectorAll('#areas button, #do button, #dial')].map((b) => b.getBoundingClientRect()).every((b) => b.height >= 44 && b.top > innerHeight * .5 && b.bottom <= innerHeight)""")
    check('area, threshold and buttons are at least 44 pixels high, in the lower half', low)
    check('most of the screen is map', await v.js("document.getElementById('sheet').getBoundingClientRect().top / innerHeight > .5"), await v.js("Math.round(document.getElementById('sheet').getBoundingClientRect().top / innerHeight * 100) + '%'"))

    d = await p.locator('#dial').bounding_box()
    await p.touchscreen.tap(d['x'] + d['width'] * .8, d['y'] + d['height'] / 2)
    high = await v.count()
    check('a tap on the scale moves the threshold', high[0] < first[0], f"{await v.text('#least')}: {high[0]}")
    await v.least(25)
    await p.tap('#areas button:has-text("Dunellen")')
    await v.settled()
    check('a preset is one tap away', await v.count() != first)

    touch = await c.new_cdp_session(p)
    send = lambda kind, *at: touch.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [{'x': at[0], 'y': at[1]}] if at else []})
    await v.rest()
    before = await v.js('lab.map.view.x')
    await send('touchStart', 200, 250)
    for i in range(8):
        await send('touchMove', 200 - i * 10, 250)
    await send('touchEnd')
    await v.rest()
    check('one finger moves the map', await v.js('lab.map.view.x') > before)

    await p.tap('#areas button:has-text("South River")')
    await v.settled()
    await v.rest()
    await p.tap('#draw')
    await loop(lambda x, y: send('touchMove', x, y), lambda x, y: send('touchStart', x, y), lambda: send('touchEnd'), 200, 260, 110, 120)
    await v.settled()
    own = await v.count()
    check('a loop drawn with a finger becomes the area', own and await v.js('lab.state.area.name') == 'Your area', f'{own[0]} of {own[1]}')
    await v.rest()
    await v.shot('phone-2-drawn')

    spot = await v.middle_of('share > .3 && covered > 6000')
    await p.touchscreen.tap(spot['x'], spot['y'])
    await p.wait_for_selector('#card:not([hidden])')
    await v.rest()
    check('a tap opens the parcel', spot['pin'] in await v.text('#source'), await v.text('#sum .calc'))
    card = await p.locator('#card').bounding_box()
    y = await v.js('lab.map.toScreen(...lab.state.picked.spot)[1]')
    check('and it stays in sight above the description', 0 < y < card['y'], f"at {y:.0f}, description from {card['y']:.0f}")
    await v.shot('phone-3-parcel')
    await p.tap('#close')
    check('closing it brings the answer back', await p.is_visible('#count') and await v.count() == own)
    check('no script errors', not v.errors, '; '.join(v.errors)[:300])
    await c.close()


async def replay(browser, base, shots):
    print('The replay of the Spark run')
    # small, because a software renderer needs long for each frame and the replay never skips time
    c = await browser.new_context(viewport={'width': 640, 'height': 420})
    v = Page(await c.new_page(), base, shots)
    await v.p.goto(base)
    await v.p.wait_for_function("+document.querySelector('#clock b').textContent > 20", timeout=60000)
    n = int((await v.text('#number')).replace(',', ''))
    check('runs and counts', n > 1000, f"{n:,} at {await v.text('#clock')}")
    await v.p.wait_for_function("+document.querySelector('#clock b').textContent >= 102", timeout=240000)
    await asyncio.sleep(1)
    check('ends after 103 seconds of the run', '19,879' in await v.text('header'), f"{await v.text('#clock')}, {await v.text('header')}")
    await v.shot('replay-end')
    await v.p.click('#again')
    await asyncio.sleep(1)
    check('starts again', float((await v.text('#clock')).split()[0]) < 60)
    await v.p.click('a:has-text("explore the map")')
    await v.settled()
    check('leads to the map', '/explore/' in v.p.url)
    await v.p.click('#back')
    await v.p.wait_for_selector('#again')
    check('and back', not v.errors, '; '.join(v.errors)[:300])
    await c.close()


async def without_webgl(browser, base, shots):
    print('A browser without WebGL2')
    c = await browser.new_context(viewport={'width': 1040, 'height': 700})
    await c.add_init_script("const get = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (kind, ...a) { return kind.startsWith('webgl') ? null : get.call(this, kind, ...a) }")
    v = Page(await c.new_page(), base, shots)
    await v.go(ready=False)
    await v.p.wait_for_selector('#notice:not([hidden])')
    check('says what is missing', 'WebGL2 is off or missing' in await v.text('#notice'))
    check('and leaves no control that does nothing', not any([await v.p.is_visible(q) for q in ('#dial', '#draw', '#copy', '#list', '#zoom', '#corner')]))
    await v.shot('without-webgl')
    await c.close()


async def timings(browser, base, shots):
    """From opening the page to the first answer, and three questions, in a fresh browser with an empty cache."""
    rows = []
    for name, size in (('desktop, 1440 by 900', dict(viewport={'width': 1440, 'height': 900})), ('phone, 390 by 844', dict(viewport={'width': 390, 'height': 844}, device_scale_factor=2, has_touch=True, is_mobile=True))):
        opened, bytes_ = [], 0
        for _ in range(5):
            c = await browser.new_context(**size)
            v = Page(await c.new_page(), base, None)
            got = []
            c.on('requestfinished', lambda r: got.append(r.url))
            t = time.time()
            await v.p.goto(base + 'explore/')
            await v.settled()
            opened.append(time.time() - t)
            await v.rest()
            bytes_ = sum(os.path.getsize(os.path.join(DOCS, u.split('?')[0].replace(base, '') + ('index.html' if u.endswith('/') else ''))) for u in {g for g in got if g.startswith(base)})
            if len(opened) < 5:
                await c.close()
        row = {'screen': name, 'seconds to the first answer': round(sorted(opened)[2], 2), 'KB for the first view': round(bytes_ / 1024)}
        for area in ('South River', 'Dunellen', 'Both counties'):
            await v.js("t => { lab.state.least = 25; [...document.querySelectorAll('#areas button')].find((b) => b.textContent.includes(t)).click() }", 'Spotswood')
            await v.settled()
            took = []
            for _ in range(20):
                took.append(await v.js("t => lab.ask('query', { points: t }).then((r) => r.work.compute)", await v.js("async (t) => { const o = lab.state.manifest.origin, a = (await (await fetch('areas.json')).json()).find((q) => q.name.includes(t)); return a.feet.map(([x, y]) => [(x - o[0]) * 10, (y - o[1]) * 10]) }", area)))
            row[f'{area}, first, ms'], row[f'{area}, median of 20, ms'] = round(took[0], 1), round(sorted(took)[10], 1)
        rows.append(row)
        await c.close()
    out = {'browser': browser.version, 'graphics': 'software renderer, no graphics card', 'cores': os.cpu_count(), 'network': 'files served from the same machine', 'rows': rows}
    print(json.dumps(out, indent=2))
    with open(os.path.join(os.path.dirname(DOCS), 'results', 'lab_browser.json'), 'w') as f:
        json.dump(out, f, indent=2)


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--shots')
    ap.add_argument('--chrome')
    ap.add_argument('--only', choices=['desktop', 'phone', 'replay', 'bare', 'timings'])
    a = ap.parse_args()
    if a.shots:
        os.makedirs(a.shots, exist_ok=True)

    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *_):
            pass
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=DOCS))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{server.server_port}/'
    async with async_playwright() as p:
        b = await p.chromium.launch(args=FLAGS, **({'executable_path': a.chrome} if a.chrome else {}))
        for name, visit in (('desktop', desktop), ('phone', phone), ('replay', replay), ('bare', without_webgl), ('timings', timings)):
            if a.only == name or (a.only is None and name != 'timings'):
                await visit(b, base, a.shots)
        await b.close()
    print(f'{passed} passed, {failed} failed')
    sys.exit(failed > 0)


asyncio.run(main())
