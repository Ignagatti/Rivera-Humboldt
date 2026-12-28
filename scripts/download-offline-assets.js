const fs = require('fs');
const path = require('path');

const assets = [
  { url: 'https://cdn.tailwindcss.com', dest: 'public/vendor/tailwindcss.js' },
  { url: 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js', dest: 'public/vendor/jspdf.umd.min.js' },
  { url: 'https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js', dest: 'public/vendor/html2pdf.bundle.min.js' },
  { url: 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css', dest: 'public/vendor/fontawesome/css/all.min.css' },
  { url: 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-solid-900.woff2', dest: 'public/vendor/fontawesome/webfonts/fa-solid-900.woff2' },
  { url: 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-regular-400.woff2', dest: 'public/vendor/fontawesome/webfonts/fa-regular-400.woff2' },
  { url: 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-brands-400.woff2', dest: 'public/vendor/fontawesome/webfonts/fa-brands-400.woff2' }
];

(async () => {
  for (const asset of assets) {
    const fullPath = path.join(__dirname, '..', asset.dest);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const res = await fetch(asset.url);
    if (!res.ok) throw new Error(`Failed ${asset.url}: ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(fullPath, buf);
    console.log(`OK ${asset.dest} (${Math.round(buf.length / 1024)} KB)`);
  }
})();
