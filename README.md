# Box card binder

A 3D binder for trading cards cut from model kit boxes. It is a plain website: no account, no server, no build step. Each person who opens it gets their own empty binder, and their cards stay in their own browser.

**Open it:** https://atomicshogun.github.io/box-card-binder/

## Install it like an app

- **iPhone or iPad:** open the address in Safari, then Share, then **Add to Home Screen**. Do this before adding cards, because the home screen app keeps its own cards, separate from Safari's.
- **Android, Windows, Mac or Linux:** in Chrome or Edge, choose **Install app** in the binder or in the browser's menu.

Once it has been opened, it also works offline.

## Links to single cards

Open a card, choose **Share card**, then **Make a link**. The link unfolds into a preview in Discord and opens the card in 3D. Nothing leaves the device until someone presses that button.

Shared cards are kept by a small Cloudflare Worker, in `service/`. Only the device that shared a card can update it or take it down, using a private key saved with the card (and in that person's own backups). Each person can make 20 links or updates a day, and everyone together 200, to stay within Cloudflare's free plan.

To look after shared cards, set a secret called `ADMIN_PASSWORD` (at least 10 characters) on the Worker in the Cloudflare dashboard, then open `/admin` on the Worker's address. Never put the password in this repository.

## Post cards to Discord

Open a card, choose **Share card**, and connect a channel with its webhook URL (in Discord: **Server Settings**, **Integrations**, **Webhooks**). Cards then post as an embed with the picture and kit details. Webhook URLs are kept only in that browser and are not included in backups. Treat one like a password: never put it in this repository.

## Where cards are kept

In the browser on that one device. Nobody else can see them, the site's owner included. Clearing the browser's site data deletes them, and Safari may clear sites that have not been opened for a while unless they are on the home screen. So save a backup now and then: **Customize**, then **Save backup**. **Restore a backup** loads that file here or on another device.

## Updating

Upload changed files over the old ones and commit. People get the new version the next time they open it, and their cards are not touched. Keep the site at the same address, because cards belong to the address they were saved under.

## Files

- `index.html`: the app
- `store.js`: saves cards on the device
- `card.js`, `card.css`, `room.svg`: the page behind a shared card link
- `service/`: the Cloudflare Worker that keeps shared cards
- `c/`: cards published by an earlier version, kept so their links still work
- `sw.js`, `manifest.webmanifest`: offline use and installing
- `icons/`: app icons and the link preview picture
- `vendor/`: PDF.js 3.11.174, Public Sans and Permanent Marker, with their licenses
