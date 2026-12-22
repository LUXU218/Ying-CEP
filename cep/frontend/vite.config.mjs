import { defineConfig } from 'vite'

const panelPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self' http://127.0.0.1:*",
  "img-src 'self' file: blob: https://*.hdslb.com https://*.biliimg.com https://*.douyinpic.com https://*.douyinstatic.com https://*.byteimg.com https://*.bytecdn.cn",
  "media-src 'self' file: blob:",
  "frame-src https://player.bilibili.com https://open.douyin.com/player/video",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ')

export default defineConfig(({ command }) => ({
  // Only the Vite preview server needs sample projects, footage and tutorial links.
  define: { __BROWSER_PREVIEW__: command === 'serve' },
  base: './',
  build: {
    target: 'chrome61',
    assetsInlineLimit: 0,
    modulePreload: false,
    // Vite otherwise injects the IIFE's styles inline, which the panel CSP blocks.
    cssCodeSplit: false,
    rollupOptions: { output: { format: 'iife', inlineDynamicImports: true } },
  },
  plugins: [{
    name: 'cep-panel-head',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle }) {
        // CEP loads index.html over file:. Chromium rejects its local module script without a JavaScript MIME type.
        const entry = Object.values(bundle).find(item => item.type === 'chunk' && item.isEntry)
        const source = `./${entry?.fileName}`
        const classic = html.replace(
          /<script\b[^>]*\bsrc=(["'])([^"']+)\1[^>]*><\/script>/g,
          (tag, _quote, src) => src === source ? `<script defer src="${src}"></script>` : tag,
        )
        if (classic === html) throw new Error('The CEP production script tag was not generated')
        return {
          html: classic.replace(/(<link rel="stylesheet") crossorigin(?=\s)/g, '$1'),
          tags: [
            { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: panelPolicy }, injectTo: 'head-prepend' },
          ],
        }
      },
    },
  }],
}))
