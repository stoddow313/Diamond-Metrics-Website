# Diamond Metrics website: upload package

Static files for the redesigned marketing site (www.diamondmetrics.ai). There is no build step and no server code. These are plain HTML, CSS, JS and images that work on any static host or web server (Netlify, Vercel, Cloudflare Pages, S3/CloudFront, Apache, Nginx, Webflow/WordPress file hosting, etc.).

## What's inside

```
index.html                    Home                    → /
how-it-works/index.html       How It Works            → /how-it-works/
sample-profile/index.html     Sample player profile   → /sample-profile/
tournaments/index.html        For tournaments         → /tournaments/
programs/index.html           Coaches & programs      → /programs/
facilities/index.html         Training facilities     → /facilities/
families/index.html           Families                → /families/
blog/index.html               Playbook (blog index)   → /blog/
blog/<article>/index.html     3 Playbook articles     → /blog/baseball-metrics-ages-13-18/ etc.
book-a-demo/index.html        Book a demo             → /book-a-demo/
404.html                      Not-found page
assets/dm.js                  Page runtime (menus, tabs, FAQ, forms)
assets/config.js              Form settings: edit this one
assets/img/                   Photos (blog/ holds the article photos)
og/*.png                      Social sharing images (1200×630), one per page
favicon.svg, favicon-32.png, apple-touch-icon.png, logo.png
sitemap.xml, robots.txt
```

## How to upload

1. Upload **everything in this folder to the web root** of www.diamondmetrics.ai, keeping the folder structure exactly as is. `index.html`, `sitemap.xml`, `robots.txt` and the favicons must sit at the top level.
2. Each page is a folder with an `index.html`, so the clean URLs (`/tournaments/`, `/programs/`…) work on any host without rewrite rules.
3. Point your host's custom 404 page to `/404.html` (most hosts pick it up automatically).
4. This README does not need to be uploaded.

## ⚠️ Don't overwrite the app

This package is **only the marketing pages**. These routes belong to the existing Diamond Metrics app and are **not** included, so keep serving them from the current setup:

- `/login` (Sign in)
- `/pricing`
- `/p/…` (player profiles, e.g. `/p/joe-larsen`)

If the app and the marketing site run on the same domain, put the app routes ahead of the static files in your routing (or host these pages and proxy those paths to the app).

## Set up the forms (required before launch)

The **Book a demo** page and the homepage email form send submissions according to `assets/config.js`:

```js
window.DM_FORM_ENDPOINT = '';                       // paste a form endpoint URL here
window.DM_FORM_EMAIL = 'info@diamondmetrics.ai';    // used only if the endpoint is empty
```

- **Recommended:** create a form endpoint (Formspree, Basin, Getform, HubSpot, Zapier webhook, or your own API) and paste its URL into `DM_FORM_ENDPOINT`. Submissions are POSTed as JSON with the fields Name, Email, School/team/organization, Role, Message, Topic and Page.
- **If left empty:** the form opens the visitor's email app with a pre-filled message to `DM_FORM_EMAIL`. That works, but some visitors will drop off at this step.

## Before going live

- [ ] Set `DM_FORM_ENDPOINT` (above) and send one test submission.
- [ ] The footer **Privacy policy** and **Terms of service** links point to `#` on every page. Search for `>Privacy policy<` and `>Terms of service<` and set the real URLs.
- [ ] Optional: add a response time under the Book a demo form (it currently reads "We'll reply by email to set up a time.").
- [ ] Optional: replace `assets/img/joe-larsen.jpg` with a higher-resolution photo (same file name, at least 800px wide).
- [ ] After launch, submit `https://www.diamondmetrics.ai/sitemap.xml` in Google Search Console, and check a link preview at opengraph.xyz or with LinkedIn's Post Inspector.

## Notes for the developer

- Every page already has its title, description, canonical URL, Open Graph/Twitter tags and sharing image. The home page also has Organization structured data with the Instagram link (@diamondmetrics.ai).
- Page content is pre-rendered into the HTML, so search engines see it without running JavaScript. `assets/dm.js` (~10 KB, no dependencies) then takes over for interactions such as the mobile menu, FAQ accordions, tabs, the flip card, the blog filter and the forms.
- Fonts load from Google Fonts (Barlow Condensed, Inter).
- To edit copy: page text lives inside each page's `<template id="dm-tpl">` block **and** in the pre-rendered `#dm-root` block just above it. Change both, or change the template and clear `#dm-root` (the page still renders, but crawlers then see less).


## Repository integration

The marketing files are stored under `public/` so Vite emits them at the website root without replacing the React application. The previous React entry is preserved as `app.html`; Vercel routes app paths to it while marketing routes serve the package HTML. The configured contact endpoint is `/api/public/contact`; if the backend cannot accept a request, the form opens the visitor's email app. Privacy links use `/privacy`. Terms links remain unchanged until the company supplies the real Terms of Service destination.
