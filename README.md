# Box card binder

A 3D binder for trading cards cut from model kit boxes. It is a plain website: no account and no build step, and nothing leaves the device unless its owner shares it. Each person who opens it gets their own empty binder, and their cards stay in their own browser.

**Open it:** https://atomicshogun.github.io/box-card-binder/

## Install it like an app

- **iPhone or iPad:** open the address in Safari, then Share, then **Add to Home Screen**. Do this before adding cards, because the home screen app keeps its own cards, separate from Safari's.
- **Android, Windows, Mac or Linux:** in Chrome or Edge, choose **Install app** in the binder or in the browser's menu.

Once it has been opened, it also works offline.

## Links to single cards

Open a card, choose **Share card**, then **Make a link**. The link unfolds into a preview in Discord and opens the card in 3D. Nothing leaves the device until someone presses that button.

Shared cards are kept by a small Cloudflare Worker, in `service/`. Only the device that shared a card can update it or take it down, using a private key saved with the card (and in that person's own backups). Each person can make 20 links or updates a day, and everyone together 200, to stay within Cloudflare's free plan.

To look after shared cards, set a secret called `ADMIN_PASSWORD` (at least 10 characters) on the Worker in the Cloudflare dashboard, then open `/admin` on the Worker's address. Never put the password in this repository.

## Series and grades

**Series** is a list of Gundam series to pick from, with their title logos (or a small poster where there is no logo). Anything else can be typed in. Cards made earlier keep their text, and get the logo by themselves when the name is recognized. **Grade** is a menu; a card that already has another grade keeps it.

The pictures come from [The Movie Database](https://www.themoviedb.org/) through the Worker, which holds the API key as the secret `TMDB_KEY`. This product uses the TMDB API but is not endorsed or certified by TMDB. Without the key, or offline, the names show as text.

## Share a whole binder, and the Friends list

Choose **Friends**, then **Share my binder**. That gives a link and a short code. Friends can flip through the binder and pick up the cards, but not change anything. The shared copy follows the binder: a few seconds after a change it is updated by itself, or as soon as the device is online and the app is open again.

Type a friend's link or code under **Friends** to keep their binder in the list, with a count of cards that are new since the last look. In the home screen app, use the code, since links open in the browser.

- Shared: card fronts and backs, kit details, instruction links, the binder's label, fabric and cover, and, if ticked, build photos and notes. Never shared: uploaded instructions and uncropped originals.
- Anyone with the link or code can look. **Stop sharing** deletes the online copy.
- There are no accounts. The private key that allows changes is kept on the device and in that person's own backups, so treat a backup as private. After restoring a backup elsewhere, only one device at a time should be the one that is changed; the app says so if two disagree.
- Limits, to stay within Cloudflare's free plan: 600 cards and 200 MB for each binder, about 4.4 GB for everyone together.

Each shared binder has its own small database in the Worker (`SharedBinder` in `service/worker.js`). The admin page at `/admin` lists them and can remove them.

## Moving previews in Discord

A shared card turns in the Discord preview, and a shared binder's cards tilt one after another. The pictures are made on the device of the person who shares, as animated WebP, and only Discord gets them; other apps show the still picture. Browsers that cannot save WebP (Safari) load a small encoder from `vendor/webp` the first time.

## Post cards to Discord

Open a card, choose **Share card**, and connect a channel with its webhook URL (in Discord: **Server Settings**, **Integrations**, **Webhooks**). Cards then post as an embed with the picture and kit details. Webhook URLs are kept only in that browser and are not included in backups. Treat one like a password: never put it in this repository.

## Where cards are kept

In the browser on that one device. Unless someone shares a card or their binder, nobody else can see them, the site's owner included. Clearing the browser's site data deletes them, and Safari may clear sites that have not been opened for a while unless they are on the home screen. So save a backup now and then: **Customize**, then **Save backup**. **Restore a backup** loads that file here or on another device.

## Updating

Upload changed files over the old ones and commit. People get the new version the next time they open it, and their cards are not touched. Keep the site at the same address, because cards belong to the address they were saved under.

## Files

- `index.html`: the app
- `store.js`: saves cards on the device
- `card.js`, `card.css`, `room.svg`: the page behind a shared card link
- `service/`: the Cloudflare Worker that keeps shared cards and binders
- `c/`: cards published by an earlier version, kept so their links still work
- `sw.js`, `manifest.webmanifest`: offline use and installing
- `icons/`: app icons and the link preview picture
- `vendor/`: PDF.js 3.11.174, Public Sans and Permanent Marker, with their licenses
