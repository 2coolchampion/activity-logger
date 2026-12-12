# Keep media in private R2 and render Candy as images

Keep the local replica small by storing catalog references in `client:web-canvas` Candy Traits. Only server-sanitized SVGs up to 8 KB may be inline, rendered strictly as sandboxed Image or Canvas bitmaps, never injected markup. Larger SVGs and raster assets belong in private R2 with sandboxed delivery for SVGs. [#88](https://github.com/2coolchampion/activity-logger/issues/88) · [#90](https://github.com/2coolchampion/activity-logger/issues/90)

In Phase 2, deduplicate originals by tenant and SHA-256 and use short-lived presigned direct uploads to keep large files out of Worker memory. Verify size before attaching media, clean up abandoned uploads and retain originals verbatim. Cache Cloudflare Images WebP/AVIF derivatives in R2, allowing JPEG XL only as an optional still-image enhancement.
