"""Logo and photo suggestions for an artist from TheAudioDB and Deezer.

The browser never talks to these services itself: the server searches and also
fetches the images. Only image addresses of the two services are fetched, so the
proxy cannot be used to reach other hosts.
"""

import json
import re
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from catalogue import name_key
from validation import ApiError

_AUDIODB = "https://www.theaudiodb.com/api/v1/json/123/search.php?s="
_DEEZER = "https://api.deezer.com/search/artist?limit=10&q="

_AUDIODB_IMAGE = re.compile(
    r"https://(?:r2|www)\.theaudiodb\.com/images/media/artist/[a-z]+/[\w.-]+\.(?:png|jpe?g)",
    re.ASCII | re.IGNORECASE,
)
_DEEZER_IMAGE = re.compile(
    r"https://(?:e-)?cdns?-images\.dzcdn\.net/images/artist/[0-9a-f]{32}/", re.ASCII
)
_IMAGE_URL = re.compile(
    rf"(?:{_AUDIODB_IMAGE.pattern}(?:/small)?"
    rf"|{_DEEZER_IMAGE.pattern}(?:250x250|1000x1000)-000000-80-0-0\.jpg)",
    re.ASCII | re.IGNORECASE,
)
_PHOTO_FIELDS = ("strArtistThumb", "strArtistWideThumb", "strArtistFanart") + tuple(
    f"strArtistFanart{n}" for n in (2, 3, 4)
)
_MIME_TYPES = {"image/png", "image/jpeg", "image/webp"}
_MAX_JSON = 2 * 1024 * 1024
_MAX_IMAGE = 10 * 1024 * 1024
_TIMEOUT = 10


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def _fetch(url: str, limit: int) -> tuple[bytes, str]:
    """The body and content type of `url`; raises OSError on any failure."""
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible)"})
    with _opener.open(req, timeout=_TIMEOUT) as r:
        data = r.read(limit + 1)
        if len(data) > limit:
            raise OSError("response too large")
        return data, r.headers.get_content_type()


def _search(url: str, name: str, key: str) -> list[dict]:
    data = json.loads(_fetch(url + urllib.parse.quote(name, safe=""), _MAX_JSON)[0])
    entries = data.get(key) if isinstance(data, dict) else None
    return [e for e in entries or [] if isinstance(e, dict)]


def _suggestion(url: str, preview: str, artist, source: str) -> dict:
    return {"url": url, "preview": preview, "artist": str(artist or ""), "source": source}


def _from_audiodb(name: str) -> tuple[list[dict], list[dict]]:
    artist = next(iter(_search(_AUDIODB, name, "artists")), {})

    def images(fields) -> list[dict]:
        urls = [str(artist.get(field) or "") for field in fields]
        return [
            _suggestion(url, url + "/small", artist.get("strArtist"), "TheAudioDB")
            for url in urls
            if _AUDIODB_IMAGE.fullmatch(url)
        ]

    return images(["strArtistLogo"]), images(_PHOTO_FIELDS)


def _from_deezer(name: str) -> tuple[list[dict], list[dict]]:
    """Deezer also returns similar artists, so only exact names count."""
    photos = []
    for artist in _search(_DEEZER, name, "data"):
        base = _DEEZER_IMAGE.match(str(artist.get("picture_xl") or ""))
        if base and name_key(str(artist.get("name") or "")) == name_key(name):
            big, small = (f"{base[0]}{n}x{n}-000000-80-0-0.jpg" for n in (1000, 250))
            photos.append(_suggestion(big, small, artist["name"], "Deezer"))
    return [], photos[:3]


def suggest_images(name: str) -> dict:
    """`{"logos": [...], "photos": [...]}`; one failing service is ignored."""

    def ask(source):
        try:
            return source(name)
        except (OSError, ValueError):
            return None

    with ThreadPoolExecutor(2) as pool:
        answers = [a for a in pool.map(ask, (_from_audiodb, _from_deezer)) if a is not None]
    if not answers:
        raise ApiError(502, "Die Bilddatenbanken sind gerade nicht erreichbar.")
    return {
        "logos": [image for logos, _ in answers for image in logos],
        "photos": [image for _, photos in answers for image in photos],
    }


def fetch_image(url: str) -> tuple[bytes, str]:
    """An image offered by `suggest_images()` and its MIME type."""
    if not _IMAGE_URL.fullmatch(url):
        raise ApiError(400, "Ungültige Bildadresse")
    try:
        data, mime = _fetch(url, _MAX_IMAGE)
    except (OSError, ValueError) as e:
        raise ApiError(502, "Das Bild konnte nicht geladen werden.") from e
    if mime not in _MIME_TYPES:
        raise ApiError(502, "Das Bild konnte nicht geladen werden.")
    return data, mime
