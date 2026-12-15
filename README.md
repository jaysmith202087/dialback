# Dial Back

Static pages for Dial Back, an iPhone app that helps you smoke, vape, drink, or use less. This repository is the public site: the landing page, privacy policy, terms of use, and support.

## Accessibility

The contrast check needs Node 22.12 or newer, the same floor `@axe-core/playwright` declares. `.nvmrc` selects the Node 22 line.

```bash
npm ci
npx playwright install --with-deps chromium
npm run a11y
```

## Deployment

GitHub Pages publishes the `main` branch at <https://jaysmith202087.github.io/dialback/>.
