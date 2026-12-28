/**
 * Google Apps Script — Receipt Upload + Donation Certificates
 *
 * Handles uploading receipt files to Google Drive under the "receipts"
 * folder, and emailing donor donation certificates as PDF attachments
 * (action=send-certificate; the PDF is made in admin/certificate.html).
 *
 * Bank statements (and the Swish donor list) live in bank.gs, and the school
 * statistics in school.gs, in the same Apps Script project.
 *
 * Folder structure created automatically:
 *   receipts / YYYY / category /
 *   certificates / YYYY /
 *   bank / (sheet + statistics cache) and bank / kontoutdrag / YYYY /
 *
 *   Categories: moskeer, transport, mat, annat
 *
 * DEPLOYMENT:
 * 1. Go to https://script.google.com → New project
 * 2. Paste this entire file into Code.gs
 * 3. Click Deploy → New Deployment → Web app
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 4. Copy the deployment URL
 * 5. Update GAS_URL in admin/index.html and admin/certificate.html
 *
 * After editing this file, redeploy with a NEW VERSION:
 *   Deploy → Manage deployments → Edit → Version: New version → Deploy
 */

// ── Main entry point ──────────────────────────────────────────

function doPost(e) {
  try {
    const action = e.parameter.action || '';

    if (action === 'verify-password') {
      return handleVerifyPassword(e);
    }
    if (action === 'upload-receipt') {
      return handleUploadReceipt(e);
    }
    if (action === 'send-certificate') {
      return handleSendCertificate(e);
    }
    if (action.indexOf('bank-') === 0) {
      return handleBank(e, action);       // bank.gs
    }
    if (action.indexOf('school-') === 0) {
      return handleSchool(e, action);     // school.gs
    }

    return jsonResponse({ success: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonResponse({ success: false, error: err.toString() });
  }
}

function doGet(e) {
  return ContentService.createTextOutput(JSON.stringify({
    status: 'ok',
    usage: 'POST with action=upload-receipt, send-certificate, bank-* or school-*'
  })).setMimeType(ContentService.MimeType.JSON);
}

// ── Action: verify-password ───────────────────────────────────

function handleVerifyPassword(e) {
  const password = (e.parameter.password || '').trim();

  if (!password) {
    return jsonResponse({ success: false, error: 'Missing password' });
  }

  const adminPassword = PropertiesService.getScriptProperties().getProperty('ADMIN_PASSWORD');

  if (password === adminPassword) {
    return jsonResponse({ success: true, authenticated: true });
  }

  return jsonResponse({ success: true, authenticated: false });
}

// ── Action: upload-receipt ────────────────────────────────────

function handleUploadReceipt(e) {
  const fileData    = e.parameter.file     || '';
  const mimeType    = e.parameter.mime     || 'application/octet-stream';
  const fileName    = e.parameter.filename || 'receipt';
  const year        = e.parameter.year     || String(new Date().getFullYear());
  const category    = e.parameter.category || 'annat';
  const receiptDate = e.parameter.receiptDate || '';
  const folderId    = e.parameter.folderId || '1M2tBkJvvyZ1zol4d9TZIjXMYezlpsi8a';

  // ── Validate required fields ──────────────────
  if (!fileData) {
    return jsonResponse({ success: false, error: 'Missing file data' });
  }

  const validCategories = ['moskeer', 'transport', 'mat', 'annat'];
  if (validCategories.indexOf(category) === -1) {
    return jsonResponse({
      success: false,
      error: 'Invalid category. Must be one of: ' + validCategories.join(', ')
    });
  }

  // Validate year range (current year ± 10 years)
  const yearNum = parseInt(year, 10);
  const currentYear = new Date().getFullYear();
  if (isNaN(yearNum) || yearNum < currentYear - 10 || yearNum > currentYear + 1) {
    return jsonResponse({ success: false, error: 'Invalid year: ' + year });
  }

  try {
    // ── Build folder structure: receipts / YYYY / category ──
    const rootFolder     = DriveApp.getFolderById(folderId);
    const receiptsFolder = getOrCreateFolder(rootFolder, 'receipts');
    const yearFolder     = getOrCreateFolder(receiptsFolder, year);
    const categoryFolder = getOrCreateFolder(yearFolder, category);

    // ── Generate unique filename with timestamp prefix ──
    const now = new Date();
    const timestamp = now.getFullYear()
      + String(now.getMonth() + 1).padStart(2, '0')
      + String(now.getDate()).padStart(2, '0') + '_'
      + String(now.getHours()).padStart(2, '0')
      + String(now.getMinutes()).padStart(2, '0')
      + String(now.getSeconds()).padStart(2, '0');

    // Extract extension from original filename
    const extMatch = fileName.match(/\.([a-zA-Z0-9]+)$/);
    const ext = extMatch ? '.' + extMatch[1] : '';
    const baseName = fileName.replace(/\.[a-zA-Z0-9]+$/, '');

    // Sanitize filename: allow only safe characters, limit length
    const safeName = baseName.replace(/[^a-zA-Z0-9åäöÅÄÖ_\- ]/g, '').substring(0, 80);
    const finalName = timestamp + '_' + safeName + ext;

    // ── Decode base64 and upload ─────────────────
    const base64Data = fileData.split(',')[1] || fileData;
    const blob = Utilities.newBlob(
      Utilities.base64Decode(base64Data),
      mimeType,
      finalName
    );

    const file = categoryFolder.createFile(blob);

    // Attach metadata as description
    const description = [
      'Original filename: ' + fileName,
      'Receipt date: ' + (receiptDate || 'N/A'),
      'Category: ' + category,
      'Uploaded: ' + now.toISOString()
    ].join('\n');
    file.setDescription(description);

    return jsonResponse({
      success: true,
      fileId: file.getId(),
      fileUrl: file.getUrl(),
      folderUrl: categoryFolder.getUrl(),
      fileName: finalName,
      category: category,
      year: year
    });

  } catch (driveErr) {
    return jsonResponse({
      success: false,
      error: 'Drive error: ' + driveErr.toString()
    });
  }
}

// ── Action: send-certificate ──────────────────────────────────
// Donor donation certificate: validates the admin password PER REQUEST
// (unlike upload-receipt), takes the certificate PDF that the admin page
// made from its preview (parameter `pdf`, base64), emails it to the donor
// via MailApp with a per-language message, and archives a copy in Drive
// under certificates/YYYY/.
//
// NOTE: MailApp sends from the script owner's account (Execute as: Me).
// Consumer accounts are limited to ~100 recipients/day.
//
// NOTE: redeploy with a NEW VERSION after editing this file:
//   Deploy → Manage deployments → Edit → Version: New version → Deploy

function handleSendCertificate(e) {
  // ── Auth (per request) ─────────────────────────
  const password = (e.parameter.password || '').trim();
  const adminPassword = PropertiesService.getScriptProperties().getProperty('ADMIN_PASSWORD');
  if (!adminPassword || password !== adminPassword) {
    return jsonResponse({ success: false, error: 'Fel lösenord. Logga in på nytt i /admin/.' });
  }

  // ── Validate ───────────────────────────────────
  const name = (e.parameter.name || '').trim();
  if (!name || name.length > 120) {
    return jsonResponse({ success: false, error: 'Namn saknas eller är för långt.' });
  }
  const email = (e.parameter.email || '').trim();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return jsonResponse({ success: false, error: 'Ogiltig e-postadress.' });
  }
  const amountRaw = String(e.parameter.amount || '').trim().replace(/\s/g, '').replace(',', '.');
  const amount = parseFloat(amountRaw);
  if (isNaN(amount) || amount <= 0 || amount > 50000000) {
    return jsonResponse({ success: false, error: 'Ogiltigt belopp.' });
  }
  const lang = (e.parameter.lang || 'sv').trim();
  if (['ar', 'en', 'sv', 'so', 'sq'].indexOf(lang) === -1) {
    return jsonResponse({ success: false, error: 'Ogiltigt språk.' });
  }

  const sqm = amount / 3000;
  const t = CERT_COPY[lang];
  const amountText = fmtAmount(lang, amount);
  const sqmText = fmtSqm(lang, sqm);

  // ── The PDF itself is made in admin/certificate.html from the preview ──
  // (exactly what the admin sees), sent here as base64.
  const pdfB64 = String(e.parameter.pdf || '').replace(/^data:[^,]*,/, '');
  if (!pdfB64) {
    return jsonResponse({ success: false, error: 'PDF saknas — ladda om sidan och försök igen.' });
  }
  let pdfBlob;
  try {
    const bytes = Utilities.base64Decode(pdfB64);
    if (bytes.length < 1000 || bytes.length > 20 * 1024 * 1024) throw new Error('fel storlek');
    // Every PDF starts with "%PDF"
    if (bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46) throw new Error('inte en PDF');
    pdfBlob = Utilities.newBlob(bytes, 'application/pdf', 'donationsintyg-' + lang + '.pdf');
  } catch (pdfErr) {
    return jsonResponse({ success: false, error: 'Ogiltig PDF: ' + pdfErr.message });
  }

  // ── Send the email first ───────────────────────
  try {
    MailApp.sendEmail({
      to: email,
      subject: t.emailSubject,
      htmlBody: t.emailBody(escHtml(name), amountText, sqmText),
      attachments: [pdfBlob]
    });
  } catch (mailErr) {
    return jsonResponse({ success: false, error: 'E-postfel: ' + mailErr.toString() });
  }

  // ── Archive a copy in Drive (failure after email → warning only) ──
  let driveWarning = '';
  let fileId = '';
  let fileUrl = '';
  try {
    const rootFolder = DriveApp.getFolderById('1M2tBkJvvyZ1zol4d9TZIjXMYezlpsi8a');
    const certFolder = getOrCreateFolder(rootFolder, 'certificates');
    const now = new Date();
    const year = String(now.getFullYear());
    const yearFolder = getOrCreateFolder(certFolder, year);
    const ts = now.getFullYear()
      + String(now.getMonth() + 1).padStart(2, '0')
      + String(now.getDate()).padStart(2, '0') + '_'
      + String(now.getHours()).padStart(2, '0')
      + String(now.getMinutes()).padStart(2, '0')
      + String(now.getSeconds()).padStart(2, '0');
    const safeName = name.replace(/[^a-zA-Z0-9åäöÅÄÖ_\- ]/g, '').substring(0, 80);
    const file = yearFolder.createFile(pdfBlob.setName('certificate_' + ts + '_' + safeName + '.pdf'));
    file.setDescription([
      'Donor name: ' + name,
      'Donor email: ' + email,
      'Amount (SEK): ' + String(amount),
      'Square meters: ' + sqmText,
      'Language: ' + lang,
      'Sent: ' + now.toISOString()
    ].join('\n'));
    fileId = file.getId();
    fileUrl = file.getUrl();
  } catch (driveErr) {
    driveWarning = 'Drive-fel: ' + driveErr.toString();
  }

  return jsonResponse({
    success: true,
    email: email,
    sqm: sqmText,
    fileId: fileId,
    fileUrl: fileUrl,
    driveWarning: driveWarning
  });
}

// ── Certificate copy (5 languages) ─────────────────────────────

const CERT_COPY = {
  sv: {
    emailSubject: 'Ditt donationsintyg — Alsalam Center I Helsingborg',
    emailBody: function (name, x, y) {
      return '<p>Assalamu alaykum ' + name + '!</p>'
        + '<p>Tack för din generösa gåva på <strong>' + x + ' kr</strong> till Alsalam Center I Helsingborg, motsvarande <strong>' + y + ' m²</strong> av moskén.</p>'
        + '<p>Bifogat finns ditt donationsintyg som PDF. Må Allah belöna dig för ditt bidrag.</p>'
        + '<p>Har du fler frågor är du välkommen att skriva till <a href="mailto:info@alsalamcenter.se">info@alsalamcenter.se</a>.</p>'
        + '<p>Med varma hälsningar,<br>Alsalam Center I Helsingborg<br>Södergatan 65–67, 252 25 Helsingborg</p>';
    }
  },
  en: {
    emailSubject: 'Your donation certificate — Alsalam Center I Helsingborg',
    emailBody: function (name, x, y) {
      return '<p>Assalamu alaykum ' + name + '!</p>'
        + '<p>Thank you for your generous donation of <strong>' + x + ' SEK</strong> to Alsalam Center I Helsingborg, corresponding to <strong>' + y + ' m²</strong> of the mosque.</p>'
        + '<p>Please find your donation certificate attached as a PDF. May Allah reward you for your contribution.</p>'
        + '<p>If you have any further questions, please write to <a href="mailto:info@alsalamcenter.se">info@alsalamcenter.se</a>.</p>'
        + '<p>With warm regards,<br>Alsalam Center I Helsingborg<br>Södergatan 65–67, 252 25 Helsingborg</p>';
    }
  },
  ar: {
    emailSubject: 'شهادة التبرع الخاصة بك — Alsalam Center I Helsingborg',
    emailBody: function (name, x, y) {
      return '<div dir="rtl">'
        + '<p>السلام عليكم ورحمة الله ' + name + '!</p>'
        + '<p>شكراً لتبرعكم الكريم بمبلغ <strong>' + x + ' كرونة سويدية</strong> لـ Alsalam Center I Helsingborg، بما يعادل <strong>' + y + ' م²</strong> من المسجد.</p>'
        + '<p>هذه شهادة التبرع الخاصة بكم بصيغة PDF.<br>تقبل الله منكم وأجزل لكم الأجر.</p>'
        + '<p>لأي استفسارات أخرى، يرجى مراسلتنا على <a href="mailto:info@alsalamcenter.se" dir="ltr">info@alsalamcenter.se</a></p>'
        + '<p>Alsalam Center I Helsingborg<br>Södergatan 65–67, 252 25 Helsingborg</p>'
        + '</div>';
    }
  },
  so: {
    emailSubject: 'Shahaadada deeqdaada — Alsalam Center I Helsingborg',
    emailBody: function (name, x, y) {
      return '<p>Assalaamu calaykum ' + name + '!</p>'
        + '<p>Waad ku mahadsan tahay deeqdaada qiimaha leh ee <strong>' + x + ' SEK</strong> ee Alsalam Center I Helsingborg, taas oo u dhiganta <strong>' + y + ' m²</strong> oo ka mid ah masjidka.</p>'
        + '<p>Shahaadadaada deeqda oo PDF ah ayaa lifaaqan. Allaah ha kaa ajiibo deeqdaada.</p>'
        + '<p>Wixii su\'aalo dheeraad ah, fadlan noogu soo qor <a href="mailto:info@alsalamcenter.se">info@alsalamcenter.se</a>.</p>'
        + '<p>Mahadnaq,<br>Alsalam Center I Helsingborg<br>Södergatan 65–67, 252 25 Helsingborg</p>';
    }
  },
  sq: {
    emailSubject: 'Certifikata juaj e donacionit — Alsalam Center I Helsingborg',
    emailBody: function (name, x, y) {
      return '<p>Selam alejkum ' + name + '!</p>'
        + '<p>Faleminderit për donacionin tuaj bujar prej <strong>' + x + ' SEK</strong> për Alsalam Center I Helsingborg, që korrespondon me <strong>' + y + ' m²</strong> të xhamisë.</p>'
        + '<p>Certifikata juaj e donacionit gjendet bashkangjitur si PDF. Allahu ju shpërbleftë për kontributin tuaj.</p>'
        + '<p>Për çdo pyetje tjetër, na shkruani në <a href="mailto:info@alsalamcenter.se">info@alsalamcenter.se</a>.</p>'
        + '<p>Me respekt,<br>Alsalam Center I Helsingborg<br>Södergatan 65–67, 252 25 Helsingborg</p>';
    }
  }
};

function fmtAmount(lang, amount) {
  const n = Math.round(amount * 100) / 100;
  // Arabic uses comma grouping ("3,000"): a space between digit groups splits
  // the number in right-to-left text, so it displayed as "000 3".
  const locale = (lang === 'en' || lang === 'ar') ? 'en-US' : 'sv-SE';
  const s = n.toLocaleString(locale, { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  return String(s).replace(/ /g, ' ');
}

function fmtSqm(lang, sqm) {
  const n = Math.round(sqm * 100) / 100;
  const decSep = lang === 'ar' ? '٫' : (lang === 'en' ? '.' : ',');
  let s = String(n).replace('.', decSep);
  if (s.indexOf(decSep) === -1) s += decSep + '0';
  return s;
}

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── Helpers ───────────────────────────────────────────────────

function getOrCreateFolder(parent, name) {
  const existing = parent.getFoldersByName(name);
  if (existing.hasNext()) return existing.next();
  return parent.createFolder(name);
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
