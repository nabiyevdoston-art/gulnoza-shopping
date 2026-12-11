require('dotenv').config();
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_FILE = path.join(__dirname, 'data', 'products.json');
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');

app.use(express.json({ limit: '1mb' }));

app.get('/admin.html', (req, res) => {
  res.set({ 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate', Pragma: 'no-cache', Expires: '0' });
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});
app.use(express.static(path.join(__dirname, 'public')));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    cb(null, `product-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|webp|gif|svg\+xml)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Faqat rasm fayllari qabul qilinadi'));
  }
});

const adminSessions = new Map();
const cancelledOrders = new Set();

function readProducts() {
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}

function writeProducts(products) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(products, null, 2), 'utf8');
}

function requireAdmin(req, res, next) {
  const token = req.get('x-admin-token');
  if (!token || !adminSessions.has(token)) return res.status(401).json({ error: 'Boshqaruv uchun tizimga kirish shart' });
  next();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}

async function sendTelegram(text) {
  const token = String(process.env.BOT_TOKEN || '').trim();
  const chatId = String(process.env.ADMIN_CHAT_ID || '').trim();
  if (!token || !chatId) return { ok: false, error: 'Telegram sozlamalari topilmadi' };

  let lastError = 'Telegramga yuborib bo‘lmadi';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true
        }),
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.ok) return { ok: true, messageId: data.result?.message_id || null };
      lastError = data.description || `Telegram API xatosi (${response.status})`;
    } catch (error) {
      lastError = error.name === 'AbortError'
        ? 'Telegramga javob vaqti tugadi'
        : 'Telegramga ulanishda xatolik';
    } finally {
      clearTimeout(timeout);
    }

    if (attempt === 1) await new Promise(resolve => setTimeout(resolve, 500));
  }

  console.error(`[Telegram] Buyurtma yuborilmadi: ${lastError}`);
  return { ok: false, error: lastError };
}

app.get('/api/products', (req, res) => {
  try { res.json(readProducts()); }
  catch (_) { res.status(500).json({ error: 'Mahsulotlar yuklanmadi' }); }
});

app.post('/api/auth', (req, res) => {
  const pin = String(req.body.pin || '');
  if (pin === String(process.env.ADMIN_PIN || '1234')) {
    const token = crypto.randomBytes(32).toString('hex');
    adminSessions.set(token, Date.now());
    return res.json({ ok: true, token });
  }
  return res.status(401).json({ ok: false, error: 'PIN kodi noto‘g‘ri' });
});

app.post('/api/auth/logout', (req, res) => {
  adminSessions.delete(req.body.token);
  res.json({ ok: true });
});

app.post('/api/products', requireAdmin, upload.single('image'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Rasm tanlanishi shart' });
    const products = readProducts();
    const stockQuantity = Math.max(0, Number(req.body.stockQuantity) || 0);
    const product = {
      id: `p-${Date.now()}`,
      name: String(req.body.name || '').trim(),
      category: String(req.body.category || ''),
      price: Math.max(0, Number(req.body.price) || 0),
      spec: String(req.body.spec || '').trim(),
      stockQuantity,
      inStock: String(req.body.inStock) !== 'false' && stockQuantity > 0,
      image: `/uploads/${req.file.filename}`
    };

    if (!product.name || !['parfyum', 'kiyimlar', 'idish-tovoq'].includes(product.category)) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: 'Mahsulot ma’lumotlari to‘liq emas' });
    }

    products.push(product);
    writeProducts(products);
    res.status(201).json(product);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Mahsulot qo‘shilmadi' });
  }
});

app.patch('/api/products/:id', requireAdmin, (req, res) => {
  try {
    const products = readProducts();
    const product = products.find(item => item.id === req.params.id);
    if (!product) return res.status(404).json({ error: 'Mahsulot topilmadi' });

    if (req.body.price !== undefined) product.price = Math.max(0, Number(req.body.price) || 0);
    if (req.body.stockQuantity !== undefined) {
      product.stockQuantity = Math.max(0, Number(req.body.stockQuantity) || 0);
      product.inStock = product.stockQuantity > 0;
    }
    if (typeof req.body.inStock === 'boolean') product.inStock = req.body.inStock && product.stockQuantity > 0;

    writeProducts(products);
    res.json(product);
  } catch (_) { res.status(500).json({ error: 'Mahsulotni yangilab bo‘lmadi' }); }
});

app.delete('/api/products/:id', requireAdmin, (req, res) => {
  try {
    const products = readProducts();
    const product = products.find(item => item.id === req.params.id);
    if (!product) return res.status(404).json({ error: 'Mahsulot topilmadi' });

    writeProducts(products.filter(item => item.id !== req.params.id));
    if (product.image?.startsWith('/uploads/')) {
      const imagePath = path.join(UPLOAD_DIR, path.basename(product.image));
      if (fs.existsSync(imagePath)) fs.unlinkSync(imagePath);
    }
    res.json({ ok: true });
  } catch (_) { res.status(500).json({ error: 'Mahsulotni o‘chirib bo‘lmadi' }); }
});

app.post('/api/order', async (req, res) => {
  const { name, phone, pickupTime, items, tg_id, tg_user, initDataUnsafe } = req.body;
  if (!String(name || '').trim() || !String(phone || '').trim() || !String(pickupTime || '').trim() || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Buyurtma ma’lumotlari to‘liq emas' });
  }

  const products = readProducts();
  const checkedItems = [];
  for (const item of items) {
    const product = products.find(p => p.id === item.id);
    if (!product) return res.status(400).json({ error: 'Mahsulot topilmadi' });
    const quantity = Math.max(1, Number(item.quantity) || 1);
    const available = Number(product.stockQuantity || 0);
    if (!product.inStock || available < quantity) {
      return res.status(400).json({ error: `${product.name}: faqat ${available} dona mavjud` });
    }
    checkedItems.push({ product, quantity, price: Number(product.price) });
  }

  for (const item of checkedItems) {
    item.product.stockQuantity = Math.max(0, item.product.stockQuantity - item.quantity);
    item.product.inStock = item.product.stockQuantity > 0;
  }
  writeProducts(products);

  const total = checkedItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const orderId = `GS-${Date.now().toString().slice(-8)}`;
  const createdAt = new Intl.DateTimeFormat('uz-UZ', {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(new Date());
  const lines = checkedItems.map((item, index) =>
    `${index + 1}. <b>${escapeHtml(item.product.name)}</b>\n   ${item.quantity} dona × ${item.price.toLocaleString('uz-UZ')} so‘m = <b>${(item.price * item.quantity).toLocaleString('uz-UZ')} so‘m</b>`
  ).join('\n');

  const telegramUser = tg_user || initDataUnsafe?.user?.username || initDataUnsafe?.user?.first_name || 'Telegram mijoz emas';
  const telegramId = tg_id || initDataUnsafe?.user?.id || '—';
  const text = `<b>🛍 YANGI BUYURTMA #${escapeHtml(orderId)}</b>\n` +
    `<b>⏰ Sana:</b> ${escapeHtml(createdAt)}\n\n` +
    `<b>👤 Mijoz:</b> ${escapeHtml(name)}\n` +
    `<b>📞 Telefon:</b> <code>${escapeHtml(phone)}</code>\n` +
    `<b>📦 Olib ketish:</b> ${escapeHtml(pickupTime)}\n\n` +
    `<b>🛒 Buyurtma tarkibi:</b>\n${lines}\n\n` +
    `<b>💰 JAMI: ${total.toLocaleString('uz-UZ')} so‘m</b>\n\n` +
    `<b>Telegram foydalanuvchi:</b> ${escapeHtml(telegramUser)}\n` +
    `<b>Telegram ID:</b> <code>${escapeHtml(telegramId)}</code>`;

  const telegramResult = await sendTelegram(text);
  res.status(200).json({
    ok: true,
    telegram: telegramResult.ok,
    telegramError: telegramResult.ok ? undefined : telegramResult.error,
    orderId,
    message: 'Buyurtma qabul qilindi'
  });
});

app.post('/api/orders/cancel', async (req, res) => {
  const orderId = String(req.body.orderId || '').trim();
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!orderId || !items.length) return res.status(400).json({ error: 'Buyurtma ma’lumotlari topilmadi' });
  if (cancelledOrders.has(orderId)) return res.status(400).json({ error: 'Buyurtma allaqachon bekor qilingan' });

  const products = readProducts();
  const lines = [];
  for (const item of items) {
    const product = products.find(p => p.id === item.id);
    if (product) {
      const quantity = Math.max(1, Number(item.quantity) || 1);
      product.stockQuantity = Number(product.stockQuantity || 0) + quantity;
      product.inStock = true;
      lines.push(`• ${escapeHtml(product.name)} × ${quantity}`);
    }
  }
  writeProducts(products);
  cancelledOrders.add(orderId);

  const text = `<b>❌ BUYURTMA BEKOR QILINDI</b>\n\n` +
    `<b>Bron raqami:</b> <code>${escapeHtml(orderId)}</code>\n` +
    `<b>Buyurtma tarkibi:</b>\n${lines.join('\n') || '• Ma’lumot mavjud emas'}`;

  const telegramResult = await sendTelegram(text);
  res.json({
    ok: true,
    telegram: telegramResult.ok,
    telegramError: telegramResult.ok ? undefined : telegramResult.error,
    message: 'Buyurtma bekor qilindi'
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`GULNOZA SHOPPING serveri ${PORT}-portda ishga tushdi`);
});
