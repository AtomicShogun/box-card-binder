# Box card binder

A 3D binder for trading cards cut from model kit boxes. It is a plain website: no account, no server, no build step. Each person who opens it gets their own empty binder, and their cards stay in their own browser.

**Open it:** https://atomicshogun.github.io/box-card-binder/

## Install it like an app

- **iPhone or iPad:** open the address in Safari, then Share, then **Add to Home Screen**. Do this before adding cards, because the home screen app keeps its own cards, separate from Safari's.
- **Android, Windows, Mac or Linux:** in Chrome or Edge, choose **Install app** in the binder or in the browser's menu.

Once it has been opened, it also works offline.

## Links to single cards

The owner of this repository can publish a card as its own page. Open a card, choose **Share card**, then **Set up links**, and paste a fine-grained GitHub token limited to this repository with **Contents: Read and write**. **Make a link** then adds a page under `c/`, and the link unfolds into a preview in Discord. The token is kept only in that browser and is not in backups. Never put it in this repository.

**Take down** removes a page from the site, but like anything on GitHub, older versions stay in the repository's history.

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
- `c/`: published cards
- `sw.js`, `manifest.webmanifest`: offline use and installing
- `icons/`: app icons and the link preview picture
- `vendor/`: PDF.js 3.11.174, Public Sans and Permanent Marker, with their licenses
