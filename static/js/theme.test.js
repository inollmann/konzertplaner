import { describe, it, expect } from 'vitest';
import { isDarkColor, THEMES } from './theme.js';

describe('isDarkColor', () => {
  it('erkennt die eingebauten Presets', () => {
    for (const { name, isLight, vars } of Object.values(THEMES)) {
      expect(isDarkColor(vars['--bg']), name).toBe(!isLight);
    }
  });
  it('bewertet Farben nach wahrgenommener Helligkeit', () => {
    expect(isDarkColor('#0000ff')).toBe(true);
    expect(isDarkColor('#ffff00')).toBe(false);
  });
});
