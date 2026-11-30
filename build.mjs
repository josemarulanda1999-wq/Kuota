// Compila la app web en la carpeta www/ (la usan el APK y la versión para PC)
import * as esbuild from 'esbuild';
import fs from 'fs';
import crypto from 'crypto';
fs.rmSync('www', { recursive: true, force: true });
fs.mkdirSync('www');
await esbuild.build({
  entryPoints: ['src/store.js'], bundle: true, minify: true, format: 'iife',
  target: ['es2019', 'chrome80'], outfile: 'www/store.js'
});
for (const f of ['index.html', 'app.js', 'plan.js', 'styles.css', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'logo_dark.png', 'logo_light.png', 'portal.html', 'portal.js', 'campo.js', 'equipo.js', 'ruta.js', 'fase2.js', 'avisos.js'])
  fs.copyFileSync('src/' + f, 'www/' + f);
// mapa (Leaflet) servido desde la propia app
if (fs.existsSync('node_modules/leaflet/dist')) fs.cpSync('node_modules/leaflet/dist', 'www/leaflet', { recursive: true });
// versión para las actualizaciones automáticas de la app instalada. "nativo" cambia solo cuando cambia la parte
// nativa (plugins de Capacitor, permisos, configuración): en ese caso hace falta instalar el APK nuevo
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const nativos = Object.entries(pkg.dependencies || {}).filter(([k]) => /^@cap/.test(k)).sort().map(([k, v]) => k + '@' + v).join(',');
const nativo = crypto.createHash('sha256').update(nativos + fs.readFileSync('capacitor.config.json', 'utf8') + fs.readFileSync('ci/android-setup.mjs', 'utf8')).digest('hex').slice(0, 16);
// cada publicación pide sus archivos con ?v=N: así ningún navegador se queda con una versión vieja guardada en caché
const ver = Number(process.env.GITHUB_RUN_NUMBER) || Date.now();
for (const h of ['index.html', 'portal.html']) {
  const ruta = 'www/' + h;
  fs.writeFileSync(ruta, fs.readFileSync(ruta, 'utf8').replace(/(src|href)="((?!https?:|\/\/|data:)[\w./-]+\.(?:js|css))"/g, `$1="$2?v=${ver}"`));
}
// si dos archivos declaran el mismo nombre, el navegador no carga nada (pantalla en negro): se frena la publicación
{
  const vm = await import('vm'), ctx = vm.createContext({});
  for (const f of ['plan.js', 'app.js', 'campo.js', 'equipo.js', 'ruta.js', 'fase2.js', 'avisos.js']) {
    try { new vm.Script(fs.readFileSync('src/' + f, 'utf8'), { filename: f }).runInContext(ctx, { timeout: 100 }); }
    catch (e) { if (e && e.name === 'SyntaxError') { console.error('ERROR en ' + f + ': ' + e.message); process.exit(1); } }
  }
}
fs.writeFileSync('www/version.json', JSON.stringify({ version: Number(process.env.GITHUB_RUN_NUMBER) || 0, nativo }));
console.log('Listo: www/');
