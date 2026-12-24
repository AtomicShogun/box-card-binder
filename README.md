# Box card binder

A 3D binder for trading cards cut from model kit boxes. It is a plain website: no account and no build step, and nothing leaves the device unless its owner shares or syncs it. Each person who opens it gets their own empty binder, and their cards stay in their own browser.

**Open it:** https://atomicshogun.github.io/box-card-binder/

## Install it like an app

**Install link:** https://atomicshogun.github.io/box-card-binder/?install opens the binder with a message that fits the device: an Install button where the browser allows one, or a short picture guide. **Install app** under the bookshelf shows the same message, and **Customize** has a button that copies the link.

On an iPhone, an iPad or a Mac's Dock, the installed app keeps its own cards, separate from Safari's, and starts out empty. If there are cards in Safari already, the message gives a code; in the new app, **Bring my cards from Safari** takes it. This uses the syncing described below.

Once it has been opened, it also works offline.

## Moving around

- **The bookshelf:** the app opens to a bookshelf. The top two shelves are for your own binder, the third is for friends' binders and slides sideways when it is full. Tap a binder to take it down. A red number means a friend added cards.
- **Open and close:** tap the cover to open the binder. Tap the empty space around it to close it from any page, and tap there once more to put it back on the shelf. Shared links go straight to the binder.
- **Look at a card:** tap it. It turns slowly by itself until you touch it, press one of its buttons or scroll its details. On a phone, scrolling moves the line between the card and its details; on a computer they sit side by side. Tap beside the card to go back.
- **Move cards:** press and hold a card (or drag it with a mouse), then drop it in any pocket. Dropping it on another card swaps the two. Nothing changes for good until **Save**; **Cancel** puts everything back.
- **Rename the binder:** close it, then tap its name.

## Links to single cards

Open a card, choose **Share card**, then **Make a link**. The link unfolds into a preview in Discord and opens the card in 3D. Nothing leaves the device until someone presses that button.

Shared cards are kept by a small Cloudflare Worker, in `service/`. Only the device that shared a card can update it or take it down, using a private key saved with the card (and in that person's own backups). Each person can make 20 links or updates a day, and everyone together 200, to stay within Cloudflare's free plan.

To look after shared cards, set a secret called `ADMIN_PASSWORD` (at least 10 characters) on the Worker in the Cloudflare dashboard, then open `/admin` on the Worker's address. Never put the password in this repository.

## Series and grades

**Series** is a list of Gundam series to pick from, with their title logos (or a poster where there is no logo; it gets its own box in the card's details). Anything else can be typed in. Cards made earlier keep their text, and get the logo by themselves when the name is recognized. **Grade** is a menu; a card that already has another grade keeps it.

The pictures come from [The Movie Database](https://www.themoviedb.org/) through the Worker, which holds the API key as the secret `TMDB_KEY`. This product uses the TMDB API but is not endorsed or certified by TMDB. Without the key, or offline, the names show as text.

## Share a whole binder, and the Friends list

Choose **Friends**, then **Share my binder**. That gives a link and a short code. Friends can flip through the binder and pick up the cards, but not change anything. The shared copy follows the binder: a few seconds after a change it is updated by itself, or as soon as the device is online and the app is open again.

Type a friend's link or code under **Friends** to keep their binder in the list, with a count of cards that are new since the last look. In the home screen app, use the code, since links open in the browser.

- Shared: card fronts and backs, kit details, instruction links, the binder's label, fabric and cover, and, if ticked, build photos and notes. Never shared: uploaded instructions and uncropped originals.
- Anyone with the link or code can look. **Stop sharing** deletes the online copy.
- There are no accounts. The private key that allows changes is kept on the device and in that person's own backups, so treat a backup as private. To use one binder on several devices, link them with **Sync between devices** instead of restoring a backup on each.
- Limits, to stay within Cloudflare's free plan: 600 cards and 200 MB for each binder, about 4.4 GB for everyone together.

Each shared binder has its own small database in the Worker (`SharedBinder` in `service/worker.js`). The admin page at `/admin` lists them and can remove them.

## Moving previews

In a link's preview, a shared card turns and a shared binder's cards tilt one after another. The pictures are made on the device of the person who shares, as animated WebP. Every app is offered the moving picture; those that cannot play it show its first frame. WhatsApp and Mastodon get the still picture, because they leave out large ones. Browsers that cannot save WebP (Safari) load a small encoder from `vendor/webp` the first time.

## Dalong reviews

A card can link to its kit's review on [dalong.net](https://www.dalong.net/). While editing a card, the app suggests matching reviews, or a link can be pasted in. **Customize**, then **Find reviews for my cards** goes through the cards that are already there. Nothing is attached without a tap. Only the link is kept; the reviews are written by dalong.net and open on that site.

## Post cards to Discord

Open a card, choose **Share card**, and connect a channel with its webhook URL (in Discord: **Server Settings**, **Integrations**, **Webhooks**). Cards then post as an embed with the picture and kit details. Webhook URLs are kept only in that browser and are not included in backups. Treat one like a password: never put it in this repository.

## Where cards are kept

In the browser on that one device. Unless someone shares a card or their binder, or syncs it between their devices, nothing leaves that device, and nobody else can see them, the site's owner included. Clearing the browser's site data deletes them, and Safari may clear sites that have not been opened for a while unless they are on the home screen. So save a backup now and then: **Customize**, then **Save backup**. **Restore a backup** loads that file here or on another device.

## The same binder on several devices

**Customize**, then **Sync between devices** keeps one binder the same on a person's own phone, tablet and computer. One device shows a code, which is typed in on the other; a code works once, for 10 minutes. After that changes travel by themselves within about a minute while the app is open, or at once with **Sync now**. If the same card was changed in two places, the newest change wins.

Everything is synced in full quality, up to 400 MB for each binder. The synced copy is kept by the Worker, in the site owner's Cloudflare account. In the app, only linked devices can open it. Syncing is not a backup: a card deleted on one device is deleted on the others too.

## Updating

Upload changed files over the old ones and commit. People get the new version the next time they open it, and their cards are not touched. Keep the site at the same address, because cards belong to the address they were saved under.

## Files

- `index.html`: the app
- `store.js`: saves cards on the device
- `card.js`, `card.css`, `room.svg`: the page behind a shared card link
- `service/`: the Cloudflare Worker that keeps shared cards, shared binders and synced copies, and fetches the logos and the list of reviews
- `c/`: cards published by an earlier version, kept so their links still work
- `sw.js`, `manifest.webmanifest`: offline use and installing
- `icons/`: app icons and the link preview picture
- `vendor/`: PDF.js 3.11.174, Public Sans and Permanent Marker, with their licenses
