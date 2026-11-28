'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');

const TEMPLATE_PATH = path.join(__dirname, '..', 'assets', 'dd689.pdf');
const F = {
  ill: 'form1[0].page1[0].Block1[0].ill[0]',
  inj: 'form1[0].page1[0].Block1[0].inj[0]',
  condition: 'form1[0].page1[0].Block1[0].TextField1[0]',
  date: 'form1[0].page1[0].Block2[0]',
  patientName: 'form1[0].page1[0].Block3-5[0].PatientName[0]',
  dodId: 'form1[0].page1[0].Block3-5[0].DoDId[0]',
  grade: 'form1[0].page1[0].Block3-5[0].Grade[0]',
  organization: 'form1[0].page1[0].Block6[0]',
  lineDutyNo: 'form1[0].page1[0].medicOfficer[0].Block10[0].No[0]',
  lineDutyYes: 'form1[0].page1[0].medicOfficer[0].Block10[0].Yes[0]',
  duty: 'form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].duty[0]',
  quarters: 'form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].quarter[0]',
  sickBay: 'form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].sickbay[0]',
  hospital: 'form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].hospital[0]',
  other: 'form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].other[0]',
  remarks: 'form1[0].page1[0].medicOfficer[0].Remarks12[0]',
};

function clean(value, max = 1200) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function parseDd689Block(reply) {
  const match = String(reply || '').match(/```dd689\s*([\s\S]*?)```/i);
  if (!match) return null;
  try {
    const data = JSON.parse(match[1].trim());
    if (!data || data.ready !== true) return null;
    const adtmcDisposition = clean(data.adtmc_disposition, 80);
    const providerNow = /provider now/i.test(adtmcDisposition) || data.provider_now === true;
    return {
      ready: true,
      protocol: clean(data.protocol, 120),
      adtmc_disposition: providerNow ? 'Provider Now' : adtmcDisposition,
      provider_now: providerNow,
      signature_allowed: !providerNow,
      dd689_disposition: clean(data.dd689_disposition, 40).toUpperCase(),
      other_disposition: clean(data.other_disposition, 120),
      condition_type: clean(data.condition_type, 20).toLowerCase(),
      medical_condition: clean(data.medical_condition, 240),
      remarks: clean(data.remarks, 900),
      treatment_instructions: clean(data.treatment_instructions, 700),
      duty_limits: clean(data.duty_limits, 500),
      quarters: clean(data.quarters, 200),
      return_precautions: clean(data.return_precautions, 500),
    };
  } catch (_) {
    return null;
  }
}

function stripDd689Block(reply) {
  return String(reply || '').replace(/```dd689\s*[\s\S]*?```/gi, '').trim();
}

function setText(form, name, value, fontSize = 9) {
  try {
    const field = form.getTextField(name);
    if (name === F.organization) field.disableMultiline();
    field.setText(clean(value, 2000));
    field.setFontSize(fontSize);
  } catch (_) { /* field absent */ }
}

function check(form, name) {
  try { form.getCheckBox(name).check(); } catch (_) { /* field absent */ }
}

function wrapText(text, font, size, maxWidth) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

async function generateDd689(input) {
  const slip = input && input.slip ? input.slip : {};
  const patient = input && input.patient ? input.patient : {};
  const medic = input && input.medic ? input.medic : {};
  const providerNow = slip.provider_now === true || /provider now/i.test(slip.adtmc_disposition || '');
  const signatureAllowed = !providerNow;
  const medicName = clean(medic.name, 120);
  const medicRank = clean(medic.rank, 80);
  const medicRole = clean(medic.role, 80) || 'Medic';
  const signedAt = clean(medic.signed_at, 80) || new Date().toISOString();
  const slipId = crypto.randomBytes(4).toString('hex').toUpperCase();

  if (signatureAllowed) {
    if (!medicName || !medicRank) throw new Error('Medic name and rank are required to sign.');
    if (medic.attested !== true) throw new Error('Medic attestation is required to sign.');
    if (!medic.signature_data_url) throw new Error('Medic signature is required.');
  }

  const template = fs.readFileSync(TEMPLATE_PATH);
  const pdf = await PDFDocument.load(template, { ignoreEncryption: true });
  const form = pdf.getForm();
  const disposition = clean(slip.dd689_disposition, 40).toUpperCase();

  if (/injur/i.test(slip.condition_type || '')) check(form, F.inj);
  else check(form, F.ill);

  setText(form, F.condition, slip.medical_condition || slip.protocol || 'Sick call screening');
  setText(form, F.date, patient.date || new Date().toISOString().slice(0, 10).replace(/-/g, ''));
  setText(form, F.patientName, patient.name);
  setText(form, F.dodId, patient.dod_id);
  setText(form, F.grade, patient.grade);
  setText(form, F.organization, '');

  if (patient.line_of_duty === 'yes') check(form, F.lineDutyYes);
  if (patient.line_of_duty === 'no') check(form, F.lineDutyNo);

  if (disposition === 'QUARTERS') check(form, F.quarters);
  else if (disposition === 'SICK BAY') check(form, F.sickBay);
  else if (disposition === 'HOSPITAL') check(form, F.hospital);
  else if (disposition === 'OTHER') check(form, F.other);
  else check(form, F.duty);

  const remarks = [
    slip.protocol ? `Protocol: ${slip.protocol}` : '',
    slip.adtmc_disposition ? `ADTMC disposition: ${slip.adtmc_disposition}` : '',
    disposition === 'OTHER' && slip.other_disposition ? `Other disposition: ${slip.other_disposition}` : '',
    slip.remarks,
    slip.treatment_instructions ? `Treatment: ${slip.treatment_instructions}` : '',
    slip.quarters ? `Quarters: ${slip.quarters}` : '',
    slip.duty_limits ? `Duty limits: ${slip.duty_limits}` : '',
    slip.return_precautions ? `Return if: ${slip.return_precautions}` : '',
    medic.aem_reviewer ? `AEM review: ${clean(medic.aem_reviewer, 160)}` : '',
    `Slip ID: ${slipId}`,
  ].filter(Boolean).join('\n');
  setText(form, F.remarks, remarks);

  const font = await pdf.embedFont(StandardFonts.Helvetica);
  try { form.updateFieldAppearances(font); } catch (_) { /* keep values */ }
  try { form.flatten(); } catch (_) { /* keep editable form if flatten fails */ }

  const page = pdf.getPages()[0];
  if (patient.organization) {
    page.drawText(clean(patient.organization, 120), { x: 365, y: 650, size: 10, font, color: rgb(0, 0, 0) });
  }
  const sigRect = { x: 307.418, y: 341.258, width: 267.164, height: 25.964 };

  if (signatureAllowed && medic.signature_data_url) {
    const base64 = String(medic.signature_data_url).split(',')[1] || '';
    const image = await pdf.embedPng(Buffer.from(base64, 'base64'));
    page.drawImage(image, {
      x: sigRect.x + 4,
      y: sigRect.y + 9,
      width: sigRect.width - 8,
      height: 15,
    });
    const signerLine = `Electronically signed by ${medicName}, ${medicRank}, ${medicRole} | ${signedAt}`;
    for (const [i, line] of wrapText(signerLine, font, 6, sigRect.width).entries()) {
      page.drawText(line, { x: sigRect.x + 2, y: sigRect.y + 2 - (i * 6), size: 6, font, color: rgb(0.15, 0.15, 0.15) });
    }
  } else {
    page.drawText('Pending provider signature. Provider Now disposition.', {
      x: sigRect.x + 4,
      y: sigRect.y + 9,
      size: 8,
      font,
      color: rgb(0.45, 0.1, 0.1),
    });
  }

  const bytes = await pdf.save();
  return { bytes: Buffer.from(bytes), slipId, signatureAllowed };
}

module.exports = { parseDd689Block, stripDd689Block, generateDd689 };
