// ═══════════════════════════════════════════════════════════
// THE JUNIOR MINER — CV ANALYZER PREMIUM
// Backend Server — Node.js + Express
// Clé API Claude centralisée | Stripe | SendGrid | Licences
// ═══════════════════════════════════════════════════════════

const express = require('express');
const cors = require('cors');
const Anthropic = require('@anthropic-ai/sdk');
const nodemailer = require('nodemailer');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : '*'
}));

// ── ENV VARIABLES (à configurer dans votre hébergeur) ──────
// ANTHROPIC_API_KEY   → votre clé Claude
// STRIPE_SECRET_KEY   → votre clé Stripe secrète
// STRIPE_WEBHOOK_SECRET → secret webhook Stripe
// SENDGRID_API_KEY    → votre clé SendGrid
// EMAIL_FROM          → thejuniorminer@outlook.com
// LICENSE_SECRET      → clé secrète pour générer les licences
// PORT                → port (défaut 3000)

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ── STRIPE (optionnel — commenter si pas encore configuré) ─
let stripe = null;
try {
  if (process.env.STRIPE_SECRET_KEY) {
    stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  }
} catch(e) { console.log('Stripe non configuré — mode sans paiement'); }

// ── RATE LIMITING SIMPLE ───────────────────────────────────
const rateMap = new Map();
function rateLimit(ip, maxPerHour = 20) {
  const now = Date.now();
  const window = 60 * 60 * 1000;
  if (!rateMap.has(ip)) rateMap.set(ip, []);
  const calls = rateMap.get(ip).filter(t => now - t < window);
  calls.push(now);
  rateMap.set(ip, calls);
  return calls.length <= maxPerHour;
}

// ── IN-MEMORY LICENSE STORE (à remplacer par DB en prod) ───
// Format: { licenseKey: { plan, email, createdAt, analysisCount, active } }
const licenseStore = new Map();

// ── FREEMIUM USAGE TRACKER (par IP) ────────────────────────
const freemiumUsage = new Map();
function checkFreemium(ip) {
  const usage = freemiumUsage.get(ip) || 0;
  return { allowed: usage < 5, remaining: Math.max(0, 5 - usage) };
}
function incrementFreemium(ip) {
  freemiumUsage.set(ip, (freemiumUsage.get(ip) || 0) + 1);
}

// ════════════════════════════════════════════════════════════
// ROUTE 1 — ANALYSE CV (endpoint principal)
// POST /api/analyze
// ════════════════════════════════════════════════════════════
app.post('/api/analyze', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.ip;

  // Rate limiting
  if (!rateLimit(ip, 30)) {
    return res.status(429).json({ error: 'Trop de requêtes. Réessayez dans 1 heure.' });
  }

  const { jobDesc, cvText, threshold = 80, sector, lang = 'fr', licenseKey, candidateName } = req.body;

  if (!jobDesc || !cvText) {
    return res.status(400).json({ error: 'Description du poste et CV requis.' });
  }

  // Vérification licence / freemium
  let plan = 'freemium';
  let analysisAllowed = false;

  if (licenseKey) {
    const lic = licenseStore.get(licenseKey.toUpperCase());
    if (lic && lic.active) {
      plan = lic.plan;
      // Limites par plan
      if (plan === 'starter' && lic.analysisCount >= 50) {
        return res.status(403).json({ error: 'Limite mensuelle Starter atteinte (50 analyses). Passez au plan Pro.' });
      }
      if (plan === 'pro' && lic.analysisCount >= 300) {
        return res.status(403).json({ error: 'Limite mensuelle Pro atteinte (300 analyses).' });
      }
      lic.analysisCount = (lic.analysisCount || 0) + 1;
      analysisAllowed = true;
    } else {
      return res.status(403).json({ error: 'Licence invalide ou expirée.' });
    }
  } else {
    // Freemium — 5 analyses/IP
    const { allowed, remaining } = checkFreemium(ip);
    if (!allowed) {
      return res.status(403).json({
        error: lang === 'fr'
          ? 'Limite freemium atteinte (5 analyses). Achetez une licence sur thejuniorminer@outlook.com'
          : 'Freemium limit reached (5 analyses). Purchase a license at thejuniorminer@outlook.com',
        upgrade: true
      });
    }
    incrementFreemium(ip);
    analysisAllowed = true;
  }

  // Prompt système
  const systemPrompt = lang === 'fr'
    ? `Tu es un expert RH senior avec 25 ans d'expérience en recrutement international, certifié SHRM et CIPD. Tu analyses des CV selon les normes GPEC, APEC, SHRM. Réponds UNIQUEMENT en JSON valide sans texte avant/après ni backticks. Format: {"score_global":<0-100>,"scores":{"competences_techniques":<0-100>,"experience":<0-100>,"formation":<0-100>,"soft_skills":<0-100>},"points_forts":["...","...","..."],"points_faibles":["...","..."],"decision":"RETENU ou REJETE","justification":"<2-3 phrases>","email_objet":"<objet>","email_corps":"<email bienveillant 3 paragraphes>"}`
    : `You are a senior HR expert, SHRM and CIPD certified. Respond ONLY in valid JSON, no text before/after, no backticks. Format: {"score_global":<0-100>,"scores":{"technical_skills":<0-100>,"experience":<0-100>,"education":<0-100>,"soft_skills":<0-100>},"strengths":["...","...","..."],"weaknesses":["...","..."],"decision":"SELECTED or REJECTED","justification":"<2-3 sentences>","email_subject":"<subject>","email_body":"<empathetic email 3 paragraphs>"}`;

  const nameSalut = candidateName || (lang === 'fr' ? 'Madame/Monsieur' : 'Dear Candidate');
  const userPrompt = lang === 'fr'
    ? `POSTE:\n${jobDesc}\n\nSECTEUR: ${sector}\nSEUIL: ${threshold}%\nCANDIDAT: ${nameSalut}\n\nCV:\n${cvText}\n\nAnalyse: Compétences (35%), Expérience (30%), Formation (20%), Soft Skills (15%). RETENU si score >= ${threshold}%. Email refus: bienveillant, encouragements, bonne chance. Email acceptation: enthousiaste, prochaines étapes.`
    : `JOB:\n${jobDesc}\n\nSECTOR: ${sector}\nTHRESHOLD: ${threshold}%\nCANDIDATE: ${nameSalut}\n\nCV:\n${cvText}\n\nAnalyze: Skills (35%), Experience (30%), Education (20%), Soft Skills (15%). SELECTED if score >= ${threshold}%. Rejection: empathetic, encourage reapply, good luck. Acceptance: enthusiastic, next steps.`;

  try {
    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2000,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }]
    });

    const raw = message.content.map(b => b.text || '').join('').trim();
    const clean = raw.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(clean);

    // Ajouter métadonnées
    parsed.analysisId = crypto.randomUUID();
    parsed.timestamp = new Date().toISOString();
    parsed.plan = plan;
    parsed.threshold = threshold;
    parsed.sector = sector;

    res.json({ success: true, result: parsed });

  } catch (err) {
    console.error('Claude API error:', err.message);
    res.status(500).json({ error: 'Erreur analyse IA: ' + err.message });
  }
});

// ════════════════════════════════════════════════════════════
// ROUTE 2 — ENVOI EMAIL AUTOMATIQUE
// POST /api/send-email
// ════════════════════════════════════════════════════════════
app.post('/api/send-email', async (req, res) => {
  const { to, subject, body, candidateName, licenseKey } = req.body;

  if (!to || !subject || !body) {
    return res.status(400).json({ error: 'Destinataire, objet et corps requis.' });
  }

  // Vérifier licence (envoi email = feature payante)
  if (licenseKey) {
    const lic = licenseStore.get(licenseKey.toUpperCase());
    if (!lic || !lic.active) {
      return res.status(403).json({ error: 'Licence requise pour l\'envoi d\'emails.' });
    }
  } else {
    return res.status(403).json({
      error: 'Licence requise pour l\'envoi automatique d\'emails.',
      upgrade: true
    });
  }

  // Configurer l'envoi via SMTP/SendGrid
  let transporter;
  if (process.env.SENDGRID_API_KEY) {
    transporter = nodemailer.createTransport({
      host: 'smtp.sendgrid.net',
      port: 587,
      auth: { user: 'apikey', pass: process.env.SENDGRID_API_KEY }
    });
  } else if (process.env.SMTP_HOST) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: process.env.SMTP_PORT || 587,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
  } else {
    return res.status(503).json({ error: 'Service email non configuré. Contactez thejuniorminer@outlook.com' });
  }

  const htmlBody = `
    <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;background:#fff;padding:40px;">
      <div style="text-align:center;border-bottom:2px solid #C8960C;padding-bottom:20px;margin-bottom:30px;">
        <div style="font-size:0.7rem;letter-spacing:0.3em;color:#C8960C;text-transform:uppercase;">The Junior Miner</div>
        <div style="font-size:0.65rem;color:#999;letter-spacing:0.2em;">Mining Digital Solution</div>
      </div>
      <div style="font-size:0.9rem;line-height:1.8;color:#333;white-space:pre-line;">${body}</div>
      <div style="margin-top:30px;padding-top:20px;border-top:1px solid #eee;font-size:0.75rem;color:#999;">
        <strong style="color:#C8960C;">The Junior Miner</strong> | Mining Digital Solution<br>
        thejuniorminer@outlook.com<br>
        <em style="font-size:0.65rem;">Cet email a été généré automatiquement par CV Analyzer Premium.</em>
      </div>
    </div>`;

  try {
    await transporter.sendMail({
      from: `"The Junior Miner" <${process.env.EMAIL_FROM || 'thejuniorminer@outlook.com'}>`,
      to,
      subject,
      text: body,
      html: htmlBody
    });
    res.json({ success: true, message: 'Email envoyé avec succès.' });
  } catch (err) {
    res.status(500).json({ error: 'Erreur envoi email: ' + err.message });
  }
});

// ════════════════════════════════════════════════════════════
// ROUTE 3 — VÉRIFICATION & ACTIVATION LICENCE
// POST /api/license/verify
// ════════════════════════════════════════════════════════════
app.post('/api/license/verify', (req, res) => {
  const { licenseKey } = req.body;
  if (!licenseKey) return res.status(400).json({ error: 'Clé requise.' });

  const key = licenseKey.toUpperCase().trim();
  const lic = licenseStore.get(key);

  if (lic && lic.active) {
    res.json({
      valid: true,
      plan: lic.plan,
      email: lic.email,
      analysisCount: lic.analysisCount || 0,
      analysisLimit: lic.plan === 'starter' ? 50 : lic.plan === 'pro' ? 300 : 999999,
      createdAt: lic.createdAt
    });
  } else {
    res.json({ valid: false });
  }
});

// ════════════════════════════════════════════════════════════
// ROUTE 4 — GÉNÉRATION LICENCE (admin)
// POST /api/license/generate  — protégée par secret admin
// ════════════════════════════════════════════════════════════
app.post('/api/license/generate', (req, res) => {
  const { adminSecret, plan, email } = req.body;

  if (adminSecret !== process.env.LICENSE_SECRET) {
    return res.status(403).json({ error: 'Non autorisé.' });
  }

  // Générer clé TJMN-XXXX-XXXX-XXXX
  const rand = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  const key = `TJMN-${rand()}-${rand()}-${rand()}`;

  licenseStore.set(key, {
    plan: plan || 'starter',
    email: email || '',
    createdAt: new Date().toISOString(),
    analysisCount: 0,
    active: true
  });

  res.json({ success: true, licenseKey: key, plan, email });
});

// ════════════════════════════════════════════════════════════
// ROUTE 5 — STRIPE CHECKOUT (Abonnements & Licences)
// POST /api/checkout
// ════════════════════════════════════════════════════════════
app.post('/api/checkout', async (req, res) => {
  if (!stripe) {
    return res.status(503).json({ error: 'Stripe non configuré. Contactez thejuniorminer@outlook.com' });
  }

  const { plan, currency = 'cad', email, successUrl, cancelUrl } = req.body;

  // Prix en centimes par devise
  const PRICES = {
    starter:   { cad: 4900,   usd: 3700,  eur: 3400  },
    pro:       { cad: 14900,  usd: 11000, eur: 9900  },
    enterprise:{ cad: 39900,  usd: 29900, eur: 27000 },
    perpetual: { cad: 290000, usd: 219900,eur: 199000 }
  };

  const NAMES = {
    starter: 'The Junior Miner — Starter',
    pro: 'The Junior Miner — Pro',
    enterprise: 'The Junior Miner — Enterprise',
    perpetual: 'The Junior Miner — Licence Perpétuelle'
  };

  if (!PRICES[plan]) return res.status(400).json({ error: 'Plan invalide.' });

  const isRecurring = plan !== 'perpetual';

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      customer_email: email,
      line_items: [{
        price_data: {
          currency: currency,
          product_data: { name: NAMES[plan], description: 'The Junior Miner CV Analyzer Premium' },
          unit_amount: PRICES[plan][currency] || PRICES[plan]['cad'],
          ...(isRecurring ? { recurring: { interval: 'month' } } : {})
        },
        quantity: 1
      }],
      mode: isRecurring ? 'subscription' : 'payment',
      success_url: successUrl || 'https://thejuniorminer.com/success?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: cancelUrl || 'https://thejuniorminer.com/pricing',
      metadata: { plan, source: 'cv_analyzer_premium' }
    });

    res.json({ success: true, checkoutUrl: session.url, sessionId: session.id });
  } catch (err) {
    res.status(500).json({ error: 'Erreur Stripe: ' + err.message });
  }
});

// ════════════════════════════════════════════════════════════
// ROUTE 6 — STRIPE WEBHOOK (génère licences après paiement)
// POST /api/webhook/stripe
// ════════════════════════════════════════════════════════════
app.post('/api/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe) return res.status(503).send('Stripe non configuré');

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed' || event.type === 'payment_intent.succeeded') {
    const session = event.data.object;
    const plan = session.metadata?.plan || 'starter';
    const email = session.customer_email || '';

    // Générer licence automatiquement
    const rand = () => crypto.randomBytes(2).toString('hex').toUpperCase();
    const key = `TJMN-${rand()}-${rand()}-${rand()}`;
    licenseStore.set(key, { plan, email, createdAt: new Date().toISOString(), analysisCount: 0, active: true });

    console.log(`Licence générée: ${key} pour ${email} (plan: ${plan})`);
    // TODO: Envoyer la clé par email au client
  }

  res.json({ received: true });
});

// ════════════════════════════════════════════════════════════
// ROUTE 7 — STATISTIQUES USAGE (dashboard admin)
// GET /api/stats
// ════════════════════════════════════════════════════════════
app.get('/api/stats', (req, res) => {
  if (req.query.secret !== process.env.LICENSE_SECRET) {
    return res.status(403).json({ error: 'Non autorisé.' });
  }

  const licenses = Array.from(licenseStore.entries()).map(([k, v]) => ({
    key: k.slice(0, 9) + '...', plan: v.plan, email: v.email,
    analyses: v.analysisCount, active: v.active, created: v.createdAt
  }));

  res.json({
    totalLicenses: licenseStore.size,
    freemiumUsers: freemiumUsage.size,
    licenses,
    uptime: process.uptime()
  });
});

// ── HEALTH CHECK ───────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'The Junior Miner CV Analyzer API',
    version: '2.0.0',
    claudeConfigured: !!process.env.ANTHROPIC_API_KEY,
    stripeConfigured: !!stripe,
    emailConfigured: !!(process.env.SENDGRID_API_KEY || process.env.SMTP_HOST)
  });
});

app.get('/', (req, res) => {
  res.json({ message: 'The Junior Miner CV Analyzer API — v2.0', docs: '/health' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`
  ◆══════════════════════════════════════◆
    THE JUNIOR MINER — CV ANALYZER API
    Port: ${PORT}
    Claude: ${process.env.ANTHROPIC_API_KEY ? '✅ Configuré' : '❌ Clé manquante'}
    Stripe: ${stripe ? '✅ Configuré' : '⚠️  Non configuré'}
    Email:  ${process.env.SENDGRID_API_KEY ? '✅ SendGrid' : process.env.SMTP_HOST ? '✅ SMTP' : '⚠️  Non configuré'}
  ◆══════════════════════════════════════◆
  `);
});

module.exports = app;
