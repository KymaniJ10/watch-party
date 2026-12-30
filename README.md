<p align="center">
  <img src="docs/hero.webp" alt="Watch Party: a film playing on a TV, with a phone controlling it" width="100%">
</p>

<p align="center">
  Play one channel, film or episode on every screen you own, in sync. Invite friends with a link, and run it all from your phone.
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="#add-a-screen">Add a screen</a> ·
  <a href="#invite-friends">Invite friends</a> ·
  <a href="#use-it-away-from-home">Away from home</a> ·
  <a href="#settings">Settings</a> ·
  <a href="#troubleshooting">Troubleshooting</a>
</p>

> [!NOTE]
> **This project was vibecoded.** Bug reports and improvements are welcome.

> [!IMPORTANT]
> **You need your own sources.** This app is only a player: it comes with no channels, films, shows or accounts, and none
> are provided or recommended here. Before it can play anything, add at least one of these:
>
> - **Live TV:** an Xtream server and your login for it
> - **Films and shows:** a Stremio **metadata** addon to browse with, and a Stremio **stream** addon to play from
>
> Only use media you have permission to access and share. See the [disclaimer](#disclaimer).

---

## What it does

| | |
|---|---|
| **Stays in sync** | The server keeps the clock and every screen follows it. If one drifts, it corrects itself. |
| **Live TV** | Your Xtream channels, with favourites, recents and what's on now and next. |
| **Movies & TV** | Browse and search through your own Stremio addons. Streams that play without converting are marked. |
| **Picks up where you left off** | Continue watching, a queue, automatic next episode and a sleep timer. |
| **Subtitles** | From the file or from your addons, with a timing adjustment. |
| **Friends join by link** | Guests watch in sync in their own browser, with chat and reactions. They can't control anything. |
| **Data saver** | A smaller version of the same video for mobile data and slow Wi-Fi, still in sync. |
| **See your connection** | A live diagram of what's coming in and going out, and who is using it. |
| **Every TV from your phone** | Change volume, mute, rename, or flash a TV's name on its screen. |
| **One connection** | The server pulls each video once and shares it, however many screens are watching. |

## The control page

Open it on any phone or computer. On an iPhone, choose **Share → Add to Home Screen** to use it like an app.

<p align="center">
  <img src="docs/control.webp" alt="The control page: Home, Live TV, Movies and TV, and Chat" width="100%">
</p>

## The player

The same page works on TVs, phones, tablets and computers, by touch, mouse or remote. Tap the picture for
fullscreen, sound, subtitles, audio tracks and picture-in-picture.

<p align="center">
  <img src="docs/player.webp" alt="The player on a phone, with its controls showing" width="100%">
</p>

Slow connection? Open the player's settings and choose **Data saver**. The server makes that version only while someone is using it.

> [!NOTE]
> Apple doesn't let web pages change the volume on iPhone and iPad. Use the side buttons there; the page has a mute button.

## Get started

You need a machine with [Docker](https://docs.docker.com/engine/install/) and its Compose plugin, ideally one at home.

**1. Download it**

```bash
mkdir watch-party && cd watch-party
curl -fLO https://raw.githubusercontent.com/KymaniJ10/watch-party/main/docker-compose.yml
curl -fL -o .env https://raw.githubusercontent.com/KymaniJ10/watch-party/main/.env.example
chmod 600 .env
```

These two files are all you need. The app itself comes as a ready-made Docker image for x86 and ARM (64-bit).

**2. Fill in your settings**

Open `.env` and fill in the password and **your own** sources. Leave a source empty if you don't use it.

| Setting | What to put |
|---|---|
| `ADMIN_PASSWORD` | A password for the control page, at least 10 characters |
| `XTREAM_URL` | Your Xtream server's address |
| `CATALOG_ADDONS` | Manifest link of your Stremio metadata addon, for browsing |
| `STREAM_ADDONS` | Manifest link of your Stremio stream addon, for playing |

**3. Start it**

```bash
docker compose up -d
```

Open `http://SERVER-IP:8787`, sign in, then sign in to Xtream on the **Live** tab.

## Add a screen

1. Open `http://SERVER-IP:8787/tv` in the TV's browser. It shows a QR code and a 6-digit code.
2. Scan the QR code, or type the digits on the control page under **Screens**. Give it a name and press **Add TV**.
3. Press **OK** on the TV once. Browsers need this before they allow sound.

If one room sounds slightly ahead or behind, open **Timing** for that TV and nudge it.

## Invite friends

<p align="center">
  <img src="docs/together.webp" alt="A film with floating reactions, and the chat beside it" width="100%">
</p>

1. On the control page, open **Screens** and find **Guests**.
2. Choose how long the link lasts (up to 30 days) and how many people can use it (up to 20), then create it.
3. Send it to your friends. They type a name and they're in. **The link is shown once**, so copy it before you leave the page.

Guests can watch, chat and react. They can't play, pause or skip, or see your queue, history or sources. You can mute or
remove someone at any time, and ending the link cuts off everyone who used it straight away.

- Friends outside your home need the app to be [reachable over HTTPS](#use-it-away-from-home).
- A removed guest could clear their browser and use the link again. To keep someone out for good, end the link.
- Chat is kept in memory only and is gone after a restart. You can turn chat and reactions off under **Chat settings**.

## See what your connection is doing

<p align="center">
  <img src="docs/connection.webp" alt="A live diagram: one stream coming in to the server and going out to each screen and guest, with speeds and a graph" width="100%">
</p>

Open **Screens** and look under **Connection**. Blue is video coming in from your sources, orange is what goes out to each
person, and dotted lines are people on data saver. Below it are the last 10 minutes and this month's totals. Only you can see it.

In Docker the incoming figure covers just this app. Without Docker, or with host networking, it covers the whole machine.

## How it works

```mermaid
flowchart LR
    X[Xtream server] --> S
    A[Stremio addons] --> S
    S["Watch Party<br/>one stream, one clock"]
    S --> T1[Living room TV]
    S --> T2[Bedroom TV]
    S --> T3[Phone]
    S --> G[Friends with a guest link]
    P([Control page]) -. play, pause, skip .-> S
```

Ordinary H.264 video is passed through untouched. HEVC, HDR, interlaced and very large video is converted first,
which is hard work for a small server, so prefer streams marked **Plays directly**.

## Use it away from home

> [!WARNING]
> Don't open port 8787 to the internet. Without HTTPS, your passwords can be read on the way.

Put it behind a reverse proxy, set `TRUST_PROXY=1` in `.env`, and in `docker-compose.yml` change the port to
`127.0.0.1:8787:8787`. Leave `TRUST_PROXY=0` when there is no proxy, or visitors can dodge the login limit.

<details open>
<summary><b>Caddy</b></summary>

```
watch.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

</details>

<details>
<summary><b>nginx</b></summary>

```nginx
server {
    listen 443 ssl;
    server_name watch.example.com;
    ssl_certificate     /path/fullchain.pem;
    ssl_certificate_key /path/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 1h;
    }
}
```

</details>

Each screen and guest downloads their own copy from the server. Three people on a 10 Mbps film need about 30 Mbps of
upload. Data saver needs about 1 Mbps each.

> [!TIP]
> If you use Cloudflare, set the address to **DNS only**. Its normal proxy restricts video, and it hides visitors' addresses
> from the login limit.

## Privacy

- Your Xtream login, addon links and stream links stay on the server. Browsers never receive them.
- Posters and channel logos come through the server too, so browsers don't see where they're hosted.
- TVs can watch only after you approve them, and guests only while their link is valid.
- Guest links are stored as fingerprints, so the working link can't be read back from the server's files.
- `.env` is kept out of git and out of the Docker image. **Treat your addon links like passwords:** anyone who has one can use your account through it.
- While a stream plays, its private link is visible in the server's own process list. Don't run this on a machine you share with people you don't trust.
- The Xtream login is stored unencrypted in the `data` volume, in a file only the app's user can read.

## Settings

All of these go in `.env`. Run `docker compose up -d` after changing it.

<details>
<summary><b>Optional settings</b></summary>

| Setting | Default | What it does |
|---|---|---|
| `XTREAM_USER_AGENT` | `VLC/3.0.21 LibVLC/3.0.21` | What the app calls itself to your Xtream server. You can also change it on the **Live** tab. |
| `AUDIO_LANG` | `eng` | Preferred audio language |
| `SUB_LANGS` | `eng` | Subtitle languages to list first |
| `MAX_HEIGHT` | `1080` | Taller video is scaled down to this |
| `VIDEO_BITRATE` | `8M` | Highest bitrate when converting |
| `FORCE_TRANSCODE` | `0` | `1` converts everything, for TVs that struggle with original files |
| `VIDEO_ENCODER` | `libx264` | Change this to convert on a GPU (see below) |
| `TRUST_PROXY` | `0` | `1` only when a reverse proxy is in front |

</details>

<details>
<summary><b>Convert on a GPU</b></summary>

Set `VIDEO_ENCODER`, uncomment the matching part of `docker-compose.yml`, then run `docker compose up -d`.
Intel and AMD also need you to [build the image yourself](#build-it-yourself).

| GPU | `VIDEO_ENCODER` | Also |
|---|---|---|
| NVIDIA | `h264_nvenc` | Needs `nvidia-container-toolkit` on the host |
| Intel or AMD | `h264_vaapi` | Uncomment the driver lines in the `Dockerfile` |

</details>

<details>
<summary><b>Update</b></summary>

```bash
docker compose pull && docker compose up -d
```

Your settings, paired TVs and sign-ins are kept.

</details>

<a id="build-it-yourself"></a>
<details>
<summary><b>Build it yourself</b></summary>

```bash
git clone https://github.com/KymaniJ10/watch-party.git && cd watch-party
```

Copy `.env.example` to `.env` and fill it in. In `docker-compose.yml`, swap the `image:` line for `build: .`, then run:

```bash
docker compose up -d --build
```

</details>

<details>
<summary><b>Run without Docker</b></summary>

You need Node.js 20.12 or newer and ffmpeg.

```bash
npm ci && node server.js
```

Run the tests with `npm test`.

</details>

## Troubleshooting

| Problem | Try this |
|---|---|
| It won't start | Run `docker compose logs watchparty`. A short or missing `ADMIN_PASSWORD` stops it. |
| Every screen buffers | Pick a 1080p stream marked **Plays directly**, or convert on a GPU. |
| One screen buffers | Usually its Wi-Fi. Choose **Data saver** on that screen, or use a cable. |
| Data saver says the server is too slow | The server can't make a second version in time. Use **Full**, or pick a stream marked **Plays directly**. |
| A friend's link doesn't open | It has ended, it's full, or the app isn't reachable from outside your home. |
| One TV stays black | Set `FORCE_TRANSCODE=1`. If that doesn't help, its browser is too old, so use a streaming stick. |
| Xtream refuses a login you know is right | Your provider may be blocking the server's IP address or the user agent. |
| The control page says too many wrong passwords | Wait 15 minutes. |

**Limits:** torrent-only streams are skipped, picture-based subtitles (common on Blu-ray) aren't supported, and each
TV needs a reasonably modern browser.

## Disclaimer

Make sure you have the necessary permission to access, use and share any media you play with this app.

This project is intended for educational and personal use. It doesn't include, host or supply any media, and it isn't
affiliated with Stremio, Xtream or any other service. The developers aren't responsible for any misuse of this
software, or for what people connect to it. It comes as is, with no warranty.

## Licence

[GNU Affero General Public License v3.0](LICENSE). You can use, change and share the app. If you share it, or run a changed
version that other people use, make its source code available under the same licence.

[LICENSING.md](LICENSING.md) has a short summary, and [NOTICE](NOTICE) lists the software by other people that it uses.
