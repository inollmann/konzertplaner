import { supportChoices, updatedChoices, addConcertBlock, addPillTag, removePill } from './event-editor.js';

const checked = choices => choices.filter(c => c.checked).map(c => c.act);

describe('supportChoices', () => {
  it('hakt bei „nicht angegeben“ und neuen Terminen alle an, bei no_support keinen', () => {
    expect(checked(supportChoices(['X', 'Y']))).toEqual(['X', 'Y']);
    expect(checked(supportChoices(['X', 'Y'], { support_present: [] }))).toEqual(['X', 'Y']);
    expect(checked(supportChoices(['X', 'Y'], { support_present: ['Y'] }))).toEqual(['Y']);
    expect(checked(supportChoices(['X', 'Y'], { support_present: [], no_support: true }))).toEqual([]);
  });
  it('behält Acts, die nur beim Termin stehen', () => {
    expect(supportChoices(['X'], { support_present: ['Z'] })).toEqual([
      { act: 'X', checked: false, extra: false }, { act: 'Z', checked: true, extra: true },
    ]);
  });
});

describe('updatedChoices', () => {
  it('lässt die Auswahl stehen und hakt neue Acts an', () => {
    const before = supportChoices(['X', 'Y'], { support_present: ['Y', 'Z'] });
    expect(checked(updatedChoices(before, ['N', 'Y', 'X']))).toEqual(['N', 'Y', 'Z']);
    expect(checked(updatedChoices(before, ['X']))).toEqual(['Z']);
    expect(checked(updatedChoices([], ['N']))).toEqual(['N']);
  });
  it('„ohne Support“ bleibt auch bei neuen Acts', () => {
    const before = supportChoices(['X'], { support_present: [], no_support: true });
    expect(checked(updatedChoices(before, ['X', 'N']))).toEqual([]);
  });
});

describe('Häkchen im Formular', () => {
  it('bleiben beim Ändern der Support-Pills erhalten', () => {
    document.body.innerHTML = `<div id="support-field"><input id="support-input"></div><div id="support-drop"></div>
      <div id="concert-blocks"></div>`;
    const boxes = () => [...document.querySelectorAll('.concert-block')].map(b =>
      [...b.querySelectorAll('.cb-sup')].map(cb => (cb.checked ? '+' : '-') + cb.dataset.act).join(' '));
    addPillTag('support', 'X');
    addPillTag('support', 'Y');
    addConcertBlock({ support_present: ['Y'] });
    addConcertBlock({ support_present: [], no_support: true });
    addConcertBlock();
    addPillTag('support', 'N');
    expect(boxes()).toEqual(['-X +Y +N', '-X -Y -N', '+X +Y +N']);
    removePill('support', 0);
    expect(boxes()).toEqual(['+Y +N', '-Y -N', '+Y +N']);
  });
});
