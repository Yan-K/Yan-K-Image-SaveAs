"""Build the release packages from extension/.

    python build.py                 -> dist/Yan-K-Image-SaveAs-v<version>.zip          (Chrome / Edge)
                                       dist/Yan-K-Image-SaveAs-v<version>-firefox.zip  (Firefox)
    python build.py --firefox DIR   -> unpacked Firefox build in DIR, for testing

The source is the Chrome / Edge extension. The Firefox build differs only in its manifest:
Firefox runs the background as a page (background.scripts) instead of a service worker, and that
page does the image work itself, so there is no offscreen document.
"""
import json, os, shutil, sys, zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(ROOT, 'extension')
GECKO_ID = 'yan-k-image-saveas@yan-k'


def firefox_manifest(m):
    m = json.loads(json.dumps(m))
    m['background'] = {'scripts': ['shared.js', 'offscreen.js', 'background.js']}
    m['permissions'] = [p for p in m['permissions'] if p != 'offscreen']
    m.pop('minimum_chrome_version', None)
    for cs in m.get('content_scripts', []):
        cs.pop('match_origin_as_fallback', None)
        cs['match_about_blank'] = True
    m['browser_specific_settings'] = {'gecko': {
        'id': GECKO_ID,
        'strict_min_version': '140.0',
        'data_collection_permissions': {'required': ['none']},
    }}
    return m


def files(skip=()):
    for d, _, names in os.walk(SRC):
        for n in sorted(names):
            p = os.path.join(d, n)
            rel = os.path.relpath(p, SRC).replace(os.sep, '/')
            if rel not in skip:
                yield p, rel


def main():
    with open(os.path.join(SRC, 'manifest.json'), encoding='utf8') as f:
        manifest = json.load(f)
    ff = json.dumps(firefox_manifest(manifest), indent=2, ensure_ascii=False) + '\n'
    skip = ('manifest.json', 'offscreen.html')

    if len(sys.argv) == 3 and sys.argv[1] == '--firefox':
        out = sys.argv[2]
        shutil.rmtree(out, ignore_errors=True)
        for p, rel in files(skip):
            os.makedirs(os.path.dirname(os.path.join(out, rel)), exist_ok=True)
            shutil.copyfile(p, os.path.join(out, rel))
        with open(os.path.join(out, 'manifest.json'), 'w', encoding='utf8') as f:
            f.write(ff)
        print('firefox build in', out)
        return

    v = manifest['version']
    os.makedirs(os.path.join(ROOT, 'dist'), exist_ok=True)

    chromium = os.path.join(ROOT, 'dist', f'Yan-K-Image-SaveAs-v{v}.zip')
    with zipfile.ZipFile(chromium, 'w', zipfile.ZIP_DEFLATED) as z:
        for p, rel in files():
            z.write(p, 'Yan-K-Image-SaveAs/' + rel)

    # addons.mozilla.org wants manifest.json at the root of the zip
    firefox = os.path.join(ROOT, 'dist', f'Yan-K-Image-SaveAs-v{v}-firefox.zip')
    with zipfile.ZipFile(firefox, 'w', zipfile.ZIP_DEFLATED) as z:
        for p, rel in files(skip):
            z.write(p, rel)
        z.writestr('manifest.json', ff)

    for out in (chromium, firefox):
        with zipfile.ZipFile(out) as z:
            assert z.testzip() is None
            print(os.path.basename(out), os.path.getsize(out), 'bytes,', len(z.namelist()), 'files')


if __name__ == '__main__':
    main()
