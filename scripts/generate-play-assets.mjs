import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FONT_BOLD = '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf';
const FONT_REG = '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf';
const FONT_MONO_BOLD = '/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Bold.ttf';
const LOGO_PATH = path.resolve('public/assets/logo.png');

const OUT_WEB = path.resolve('public/store-screenshots');
const args = process.argv.slice(2);
const RAW_DIR_FLAG_IDX = args.indexOf('--raw-dir');
const RAW_DIR = RAW_DIR_FLAG_IDX >= 0 && args[RAW_DIR_FLAG_IDX + 1]
  ? path.resolve(args[RAW_DIR_FLAG_IDX + 1])
  : null;
const EXPORT_PLAY = args.includes('--play-dir');
const EXPORT_WEBP = args.includes('--webp');
const OUT_PLAY = path.resolve('play-store-assets');
const TMP_DIR = path.resolve('/tmp/vjexa-play-gen');

fs.mkdirSync(OUT_WEB, { recursive: true });
if (EXPORT_PLAY) fs.mkdirSync(OUT_PLAY, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

// Desktop-matched palette (sampled directly from 01-studio-workspace.png .. 04-midi-controller-setup.png)
const BG_COLOR = '#000000';
const KICKER_COLOR = '#2fc4d9';
const HEADLINE_COLOR = '#f2f5f8';
const SUBTITLE_COLOR = '#9eadbf';
const PILL_BG = '#0a0d12';
const PILL_BORDER = '#2b3d52';
const PILL_TEXT = '#dce3ec';
const FRAME_SIDE_COLOR = '#2b3d52';
const FRAME_TOP_LEFT = '#2fc4d9';
const FRAME_TOP_MID = '#57d6c9';
const FRAME_TOP_RIGHT = '#f0a43a';

const SLIDES = [
  {
    num: '01',
    slug: 'output',
    pillLabel: '01 / 05 · OUTPUT',
    aistudioSrc: path.resolve('public/assets/aistudio/Screenshot_20261226_205350_VJexa_336adcbf.jpg'),
    headline: 'Live Output Control',
    subtitle: 'Transitions, BPM, Audio React & Master Sliders',
  },
  {
    num: '02',
    slug: 'layers',
    pillLabel: '02 / 05 · LAYERS',
    aistudioSrc: path.resolve('public/assets/aistudio/Screenshot_20261226_205355_VJexa_07cb0c51.jpg'),
    headline: 'Stack & Blend Layers',
    subtitle: 'Real-Time Visibility, Opacity & Blend Modes',
  },
  {
    num: '03',
    slug: 'decks',
    pillLabel: '03 / 05 · DECKS',
    aistudioSrc: path.resolve('public/assets/aistudio/Screenshot_20261226_205359_VJexa_c11ab8d6.jpg'),
    headline: 'Trigger Live Decks',
    subtitle: 'Import Video Loops & Fire Cues Instantly',
  },
  {
    num: '04',
    slug: 'media',
    pillLabel: '04 / 05 · MEDIA',
    aistudioSrc: path.resolve('public/assets/aistudio/Screenshot_20261226_205403_VJexa_5900efd6.jpg'),
    headline: 'Camera, Audio & Text',
    subtitle: 'Add Live Feeds, Visualizers & Text Overlays',
  },
  {
    num: '05',
    slug: 'remote',
    pillLabel: '05 / 05 · REMOTE',
    aistudioSrc: path.resolve('public/assets/aistudio/Screenshot_20261226_205408_VJexa_099ce17e.jpg'),
    headline: 'Wireless QR Remote',
    subtitle: 'Pair with VJexa Desktop over Local Wi-Fi',
  },
];

function run(cmd, cmdArgs) {
  execFileSync(cmd, cmdArgs, { stdio: 'inherit' });
}

function resolveSlideSource(slide) {
  if (RAW_DIR) {
    const candidatePng = path.join(RAW_DIR, `play_${slide.num}_${slide.slug}.png`);
    if (fs.existsSync(candidatePng)) return candidatePng;
    const candidateJpg = path.join(RAW_DIR, `play_${slide.num}_${slide.slug}.jpg`);
    if (fs.existsSync(candidateJpg)) return candidateJpg;
  }
  if (fs.existsSync(slide.aistudioSrc)) return slide.aistudioSrc;
  throw new Error(
    `Missing source screenshot for slide ${slide.num} (${slide.slug}). Provide --raw-dir or place files in public/assets/aistudio/.`,
  );
}

/**
 * Generates a rounded rectangle border PNG matching the VJexa Desktop showcase frame:
 * crisp `#2b3d52` hairline around sides & bottom, smoothly transitioning to the
 * signature cyan -> teal -> amber gradient hairline across the top edge.
 */
function buildGradientFrameBorder(w, h, radius, strokeWidth, fadeHeight, outPath) {
  const strokeMaskTmp = path.join(TMP_DIR, `border_mask_${w}x${h}_${strokeWidth}.png`);
  const half = strokeWidth / 2;
  run('convert', [
    '-size', `${w}x${h}`,
    'xc:black',
    '-fill', 'none',
    '-stroke', 'white',
    '-strokewidth', String(strokeWidth),
    '-draw', `roundrectangle ${half},${half} ${w - 1 - half},${h - 1 - half} ${radius},${radius}`,
    strokeMaskTmp,
  ]);

  // Horizontal cyan -> teal -> amber gradient across top edge
  const topGradTmp = path.join(TMP_DIR, `top_grad_${w}x${h}.png`);
  const leftW = Math.round(w * 0.52);
  const rightW = w - leftW;
  run('convert', [
    '(', '-size', `${h}x${leftW}`, `gradient:${FRAME_TOP_LEFT}-${FRAME_TOP_MID}`, '-rotate', '-90', ')',
    '(', '-size', `${h}x${rightW}`, `gradient:${FRAME_TOP_MID}-${FRAME_TOP_RIGHT}`, '-rotate', '-90', ')',
    '+append',
    '-resize', `${w}x${h}!`,
    topGradTmp,
  ]);

  // Vertical alpha mask: opaque at top edge, fading quickly down into steel-slate side border
  const fadeMaskTmp = path.join(TMP_DIR, `fade_mask_${w}x${h}.png`);
  const solidTop = Math.max(4, Math.round(radius * 0.6));
  const restH = Math.max(1, h - solidTop - fadeHeight);
  run('convert', [
    '-size', `${w}x${solidTop}`, 'xc:white',
    '-size', `${w}x${fadeHeight}`, 'gradient:white-black',
    '-size', `${w}x${restH}`, 'xc:black',
    '-append',
    fadeMaskTmp,
  ]);

  // Composite steel-slate base + faded top cyan->amber gradient, then clip to rounded border stroke
  run('convert', [
    '-size', `${w}x${h}`, `xc:${FRAME_SIDE_COLOR}`,
    topGradTmp,
    fadeMaskTmp,
    '-compose', 'Over', '-composite',
    strokeMaskTmp,
    '-alpha', 'off',
    '-compose', 'CopyOpacity', '-composite',
    outPath,
  ]);
}

function buildFramedScreenshot(srcPath, targetWidth, radius, strokeWidth, fadeHeight, outPath, shadowBlur = 0) {
  const scaledTmp = path.join(TMP_DIR, `scaled_${path.basename(outPath)}`);
  run('convert', [
    srcPath,
    '-filter', 'Lanczos',
    '-resize', `${targetWidth}x`,
    '-strip',
    scaledTmp,
  ]);

  const [w, h] = execFileSync('identify', ['-format', '%w %h', scaledTmp], { encoding: 'utf8' })
    .trim()
    .split(/\s+/)
    .map(Number);

  // Smooth rounded-corner mask slightly inside edge so any legacy corner bevel is cleanly clipped
  const maskTmp = path.join(TMP_DIR, `mask_${path.basename(outPath)}`);
  run('convert', [
    '-size', `${w}x${h}`,
    'xc:black',
    '-fill', 'white',
    '-draw', `roundrectangle 0,0 ${w - 1},${h - 1} ${radius},${radius}`,
    maskTmp,
  ]);

  const maskedTmp = path.join(TMP_DIR, `masked_${path.basename(outPath)}`);
  run('convert', [
    scaledTmp,
    maskTmp,
    '-alpha', 'off',
    '-compose', 'CopyOpacity', '-composite',
    maskedTmp,
  ]);

  const borderTmp = path.join(TMP_DIR, `border_${path.basename(outPath)}`);
  buildGradientFrameBorder(w, h, radius, strokeWidth, fadeHeight, borderTmp);

  const pad = shadowBlur > 0 ? Math.ceil(shadowBlur * 2.2) : 6;
  const fw = w + pad * 2;
  const fh = h + pad * 2;

  const layers = [
    '-size', `${fw}x${fh}`,
    'xc:none',
  ];

  if (shadowBlur > 0) {
    layers.push(
      '(',
        '-size', `${w}x${h}`, 'xc:none',
        '-fill', 'rgba(0,0,0,0.82)',
        '-draw', `roundrectangle 0,0 ${w - 1},${h - 1} ${radius},${radius}`,
        '-blur', `0x${shadowBlur}`,
      ')',
      '-geometry', `+${pad}+${pad + 6}`,
      '-compose', 'Over', '-composite',
    );
  }

  layers.push(
    maskedTmp,
    '-geometry', `+${pad}+${pad}`,
    '-compose', 'Over', '-composite',
    borderTmp,
    '-geometry', `+${pad}+${pad}`,
    '-compose', 'Over', '-composite',
    outPath,
  );

  run('convert', layers);
  return { w, h, fw, fh, pad };
}

function buildLogoTile(size, radius, outPath) {
  run('convert', [
    LOGO_PATH,
    '-filter', 'Lanczos',
    '-resize', `${size}x${size}`,
    '(',
      '-size', `${size}x${size}`, 'xc:black',
      '-fill', 'white',
      '-draw', `roundrectangle 0,0 ${size - 1},${size - 1} ${radius},${radius}`,
    ')',
    '-alpha', 'off',
    '-compose', 'CopyOpacity', '-composite',
    outPath,
  ]);
}

function encodeWebp(pngPath, webpPath, width, height, quality) {
  run('ffmpeg', [
    '-y',
    '-loglevel', 'error',
    '-i', pngPath,
    '-vf', `scale=${width}:${height}:flags=lanczos`,
    '-c:v', 'libwebp',
    '-quality', String(quality),
    '-compression_level', '6',
    '-preset', 'picture',
    webpPath,
  ]);
}

// Pre-build reusable rounded logo tiles
const smallLogoTmp = path.join(TMP_DIR, 'logo_40.png');
buildLogoTile(40, 9, smallLogoTmp);

const featureLogoTmp = path.join(TMP_DIR, 'logo_84.png');
buildLogoTile(84, 18, featureLogoTmp);

// 1. Generate 5 vertical 9:16 promo screenshots (1080x1920 PNG) — desktop-matched pure black style
for (let idx = 0; idx < SLIDES.length; idx++) {
  const slide = SLIDES[idx];
  const srcPath = resolveSlideSource(slide);
  const baseName = `play_${slide.num}_${slide.slug}`;
  const framePath = path.join(TMP_DIR, `frame_${baseName}.png`);
  const pngOut = path.join(OUT_WEB, `${baseName}.png`);

  // Target 770px wide frame (matches clean centered margins with desktop cyan->amber top hairline)
  const frame = buildFramedScreenshot(srcPath, 770, 42, 3, 190, framePath, 0);
  const frameX = Math.round((1080 - frame.fw) / 2);
  const frameY = 326 - frame.pad;

  // Desktop-matched top-right status pill (subtle dark slate with thin vertical cyan accent bar)
  const pillX1 = 744;
  const pillY1 = 68;
  const pillX2 = 1000;
  const pillY2 = 120;

  run('convert', [
    '-size', '1080x1920',
    `xc:${BG_COLOR}`,
    // Small rounded VJexa logo tile
    smallLogoTmp,
    '-gravity', 'NorthWest',
    '-geometry', '+80+74',
    '-compose', 'Over', '-composite',
    // Brand mono kicker matching desktop "VJEXA · WINDOWS DESKTOP"
    '-font', FONT_MONO_BOLD,
    '-pointsize', '20',
    '-kerning', '1.8',
    '-fill', KICKER_COLOR,
    '-gravity', 'NorthWest',
    '-annotate', '+136+82',
    'VJEXA · ANDROID MOBILE',
    // Right-aligned subtle status pill matching desktop "01 / 04 · WORKSPACE"
    '-fill', PILL_BG,
    '-stroke', PILL_BORDER,
    '-strokewidth', '1.5',
    '-draw', `roundrectangle ${pillX1},${pillY1} ${pillX2},${pillY2} 10,10`,
    '-stroke', 'none',
    // Small vertical cyan accent indicator inside pill
    '-fill', KICKER_COLOR,
    '-draw', `roundrectangle ${pillX1 + 20},${pillY1 + 14} ${pillX1 + 25},${pillY2 - 14} 2,2`,
    '-font', FONT_MONO_BOLD,
    '-pointsize', '16',
    '-kerning', '1.4',
    '-fill', PILL_TEXT,
    '-gravity', 'NorthWest',
    '-annotate', `+${pillX1 + 40}+${pillY1 + 16}`,
    slide.pillLabel,
    // Crisp bold Title Case headline (matches desktop visual hierarchy)
    '-font', FONT_BOLD,
    '-pointsize', '62',
    '-kerning', '-0.5',
    '-fill', HEADLINE_COLOR,
    '-gravity', 'NorthWest',
    '-annotate', '+80+152',
    slide.headline,
    // Muted slate subtitle
    '-font', FONT_REG,
    '-pointsize', '27',
    '-kerning', '0',
    '-fill', SUBTITLE_COLOR,
    '-gravity', 'NorthWest',
    '-annotate', '+80+236',
    slide.subtitle,
    // Framed real Android app screenshot with desktop-matched hairline border
    framePath,
    '-gravity', 'NorthWest',
    '-geometry', `+${frameX}+${frameY}`,
    '-compose', 'Over', '-composite',
    '-alpha', 'off',
    '-depth', '8',
    '-strip',
    '-colorspace', 'sRGB',
    pngOut,
  ]);

  if (EXPORT_PLAY) fs.copyFileSync(pngOut, path.join(OUT_PLAY, `${baseName}.png`));
  if (EXPORT_WEBP) encodeWebp(pngOut, path.join(OUT_WEB, `${baseName}.webp`), 720, 1280, 76);

  console.log(`Generated ${baseName}.png (1080x1920)`);
}

// 2. Generate Google Play Feature Graphic (1024x500 PNG) — desktop-matched pure black style
{
  const shotBackRaw = path.join(TMP_DIR, 'feat_shot_back.png');
  const shotFrontRaw = path.join(TMP_DIR, 'feat_shot_front.png');
  const shotBackRot = path.join(TMP_DIR, 'feat_shot_back_rot.png');
  const shotFrontRot = path.join(TMP_DIR, 'feat_shot_front_rot.png');

  buildFramedScreenshot(resolveSlideSource(SLIDES[4]), 186, 16, 2, 58, shotBackRaw, 10);
  buildFramedScreenshot(resolveSlideSource(SLIDES[0]), 206, 18, 2, 64, shotFrontRaw, 14);

  run('convert', [
    shotBackRaw,
    '-background', 'none',
    '-virtual-pixel', 'transparent',
    '-distort', 'SRT', '8',
    '+repage',
    shotBackRot,
  ]);
  run('convert', [
    shotFrontRaw,
    '-background', 'none',
    '-virtual-pixel', 'transparent',
    '-distort', 'SRT', '-5',
    '+repage',
    shotFrontRot,
  ]);

  const featureWebPng = path.join(OUT_WEB, 'feature_graphic.png');

  run('convert', [
    '-size', '1024x500',
    `xc:${BG_COLOR}`,
    // Back angled phone (Remote)
    shotBackRot,
    '-gravity', 'NorthWest',
    '-geometry', '+738+36',
    '-compose', 'Over', '-composite',
    // Front angled phone (Output Controls)
    shotFrontRot,
    '-gravity', 'NorthWest',
    '-geometry', '+564+30',
    '-compose', 'Over', '-composite',
    // Rounded logo tile
    featureLogoTmp,
    '-gravity', 'NorthWest',
    '-geometry', '+76+116',
    '-compose', 'Over', '-composite',
    // Bold wordmark beside logo
    '-font', FONT_BOLD,
    '-pointsize', '70',
    '-kerning', '-1',
    '-fill', HEADLINE_COLOR,
    '-gravity', 'NorthWest',
    '-annotate', '+180+122',
    'VJexa',
    // Desktop-matched dark pill with tiny vertical cyan accent bar
    '-fill', PILL_BG,
    '-stroke', PILL_BORDER,
    '-strokewidth', '1.5',
    '-draw', 'roundrectangle 76,228 292,268 9,9',
    '-stroke', 'none',
    '-fill', KICKER_COLOR,
    '-draw', 'roundrectangle 92,239 96,257 2,2',
    '-font', FONT_MONO_BOLD,
    '-pointsize', '15',
    '-kerning', '1.4',
    '-fill', PILL_TEXT,
    '-gravity', 'NorthWest',
    '-annotate', '+110+239',
    'ANDROID MOBILE',
    // Clean Title Case headline
    '-font', FONT_BOLD,
    '-pointsize', '34',
    '-kerning', '-0.4',
    '-fill', HEADLINE_COLOR,
    '-gravity', 'NorthWest',
    '-annotate', '+76+298',
    'Live Visuals & Remote',
    // Muted slate subtitle
    '-font', FONT_REG,
    '-pointsize', '20',
    '-kerning', '0',
    '-fill', SUBTITLE_COLOR,
    '-gravity', 'NorthWest',
    '-annotate', '+76+348',
    'Decks, Layers & Wireless QR Control',
    // Subtle hairline cyan->amber accent matching desktop frame top
    '-fill', FRAME_TOP_LEFT,
    '-draw', 'roundrectangle 76,392 164,395 1.5,1.5',
    '-fill', FRAME_TOP_RIGHT,
    '-draw', 'roundrectangle 164,392 204,395 1.5,1.5',
    '-alpha', 'off',
    '-depth', '8',
    '-strip',
    '-colorspace', 'sRGB',
    featureWebPng,
  ]);

  if (EXPORT_PLAY) fs.copyFileSync(featureWebPng, path.join(OUT_PLAY, 'feature_graphic.png'));
  if (EXPORT_WEBP) encodeWebp(featureWebPng, path.join(OUT_WEB, 'feature_graphic.webp'), 1024, 500, 82);

  console.log('Generated feature_graphic.png (1024x500)');
}

// Cleanup temp directory
fs.rmSync(TMP_DIR, { recursive: true, force: true });
