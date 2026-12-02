import { describe, expect, it } from 'vitest';
import { displayTerm } from './display.js';

describe('displayTerm', () => {
  it.each([
    ['clinical trials', 'Clinical trials'],
    ['protocol review', 'Protocol review'],
    ['excel', 'Excel'],
    ['', ''],
  ])('shows %j in sentence case as %j', (stored, shown) => {
    expect(displayTerm(stored)).toBe(shown);
  });

  it.each([
    ['sql', 'SQL'],
    ['m&a', 'M&A'],
    ['r', 'R'],
    ['r programming', 'R programming'],
    ['aml', 'AML'],
    ['esg', 'ESG'],
    ['kyc', 'KYC'],
    ['ich-gcp', 'ICH-GCP'],
    ['gdpr', 'GDPR'],
    ['ifrs', 'IFRS'],
    ['dcf', 'DCF'],
    ['vba', 'VBA'],
    ['lbo modelling', 'LBO modelling'],
    ['pk modelling', 'PK modelling'],
    ['icd-10', 'ICD-10'],
    ['ip law', 'IP law'],
    ['power bi', 'Power BI'],
    ['ibm spss', 'IBM SPSS'],
    ['sas programming', 'SAS programming'],
    ['c++', 'C++'],
    ['js', 'JS'],
  ])('keeps the acronym in %j in capitals: %j', (stored, shown) => {
    expect(displayTerm(stored)).toBe(shown);
  });

  it('only changes whole words, so a word that contains an acronym is left alone', () => {
    expect(displayTerm('radiology')).toBe('Radiology');
    expect(displayTerm('privacy')).toBe('Privacy');
    expect(displayTerm('stakeholder management')).toBe('Stakeholder management');
  });

  it('only changes how the term looks, so the rest stays as it was saved', () => {
    expect(displayTerm('good clinical practice (GCP)')).toBe('Good clinical practice (GCP)');
  });
});
