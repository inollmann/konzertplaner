"""Image suggestions: parsing of both services and the limits of the image proxy."""

import json

import pytest

import artist_images

ADB = "https://r2.theaudiodb.com/images/media/artist/"
DZ = "https://cdn-images.dzcdn.net/images/artist/" + "a" * 32 + "/"


@pytest.fixture
def web(monkeypatch):
    """Answers by URL prefix; an exception as answer is raised."""
    answers = {
        artist_images._AUDIODB: {
            "artists": [
                {
                    "strArtist": "AC/DC",
                    "strArtistLogo": ADB + "logo/x.png",
                    "strArtistThumb": ADB + "thumb/x.jpg",
                    "strArtistFanart": "https://evil.example/x.jpg",
                    "strArtistFanart2": None,
                }
            ]
        },
        artist_images._DEEZER: {
            "data": [
                {"name": "ac/dc", "picture_xl": DZ + "1000x1000-000000-80-0-0.jpg"},
                {"name": "Other", "picture_xl": DZ + "1000x1000-000000-80-0-0.jpg"},
                {
                    "name": "AC/DC",
                    "picture_xl": "https://cdn-images.dzcdn.net/images/artist//1000x1000.jpg",
                },
            ]
        },
    }
    asked = []

    def fetch(url, limit):
        asked.append(url)
        for prefix, answer in answers.items():
            if url.startswith(prefix):
                if isinstance(answer, Exception):
                    raise answer
                if isinstance(answer, tuple):
                    return answer
                return json.dumps(answer).encode(), "application/json"
        raise AssertionError(url)

    monkeypatch.setattr(artist_images, "_fetch", fetch)
    answers["asked"] = asked
    return answers


def test_suggestions_of_both_services(client, web):
    data = client.get("/api/artist-images?q=AC/DC").get_json()
    assert [i["url"] for i in data["logos"]] == [ADB + "logo/x.png"]
    assert [(i["url"], i["source"]) for i in data["photos"]] == [
        (ADB + "thumb/x.jpg", "TheAudioDB"),
        (DZ + "1000x1000-000000-80-0-0.jpg", "Deezer"),
    ]
    assert all(url.endswith("AC%2FDC") for url in web["asked"])
    for image in data["logos"] + data["photos"]:
        assert artist_images._IMAGE_URL.fullmatch(image["url"])
        assert artist_images._IMAGE_URL.fullmatch(image["preview"])


def test_one_service_may_fail_but_not_both(client, web):
    web[artist_images._AUDIODB] = OSError("down")
    data = client.get("/api/artist-images?q=AC/DC").get_json()
    assert (len(data["logos"]), len(data["photos"])) == (0, 1)
    web[artist_images._DEEZER] = (b"<html>", "text/html")
    assert client.get("/api/artist-images?q=AC/DC").status_code == 502


def test_unknown_artist_and_missing_name(client, web):
    web[artist_images._AUDIODB] = {"artists": None}
    web[artist_images._DEEZER] = {"data": []}
    assert client.get("/api/artist-images?q=xy").get_json() == {"logos": [], "photos": []}
    assert client.get("/api/artist-images?q=%20").status_code == 400


def test_image_proxy(client, web):
    web[ADB] = (b"png", "image/png")
    resp = client.get("/api/artist-images/file", query_string={"url": ADB + "logo/x.png/small"})
    assert (resp.status_code, resp.data, resp.mimetype) == (200, b"png", "image/png")
    for answer in ((b"<svg>", "image/svg+xml"), (b"<html>", "text/html"), OSError("x")):
        web[ADB] = answer
        resp = client.get("/api/artist-images/file", query_string={"url": ADB + "logo/x.png"})
        assert resp.status_code == 502


@pytest.mark.parametrize(
    "url",
    [
        "",
        "http://169.254.169.254/latest/meta-data",
        "file:///etc/passwd",
        ADB.replace("https", "http") + "logo/x.png",
        ADB + "logo/../../x.png",
        ADB + "logo/x.png?next=1",
        ADB + "logo/x.png\n",
        ADB.replace(".com", ".com.evil.example") + "logo/x.png",
        ADB.replace("https://", "https://evil.example/@") + "logo/x.png",
        ADB.replace("r2.", "r2x") + "logo/x.png",
        DZ + "1000x1000-000000-80-0-0.svg",
    ],
)
def test_image_proxy_refuses_other_addresses(client, web, url):
    resp = client.get("/api/artist-images/file", query_string={"url": url})
    assert resp.status_code == 400
    assert web["asked"] == []


def test_redirects_are_not_followed():
    handler = artist_images._NoRedirect()
    assert handler.redirect_request(None, None, 302, "", {}, "http://localhost/") is None
