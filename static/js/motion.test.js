import { expand, flip, glide, play, resize, slideIn } from './motion.js';

const px = v => parseFloat(v) || 0;
/** Lage je Element; der Behälter liegt bei (100, 10). */
let rects;
/** Alle gestarteten Animationen, laufende zuerst nach Start geordnet. */
let runs;
const place = (el, left, top, width, height = 40) => { rects.set(el, { left, top, width, height, right: left + width, bottom: top + height }); };
const of = el => runs.filter(r => r.el === el && !r.cancelled);

beforeEach(() => {
  rects = new Map();
  runs = [];
  vi.stubGlobal('matchMedia', undefined);
  Element.prototype.getBoundingClientRect = function () { return /** @type {any} */ (rects.get(this) || { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }); };
  Element.prototype.animate = function (frames, options) {
    const run = { el: this, frames, options, cancelled: false, onfinish: null, oncancel: null, cancel() { if (!this.cancelled) { this.cancelled = true; this.oncancel?.(); } } };
    runs.push(run);
    return /** @type {any} */ (run);
  };
});
afterEach(() => { delete Element.prototype.getBoundingClientRect; delete Element.prototype.animate; vi.unstubAllGlobals(); });

describe('glide', () => {
  let box, a, b;
  /** Zwei Schaltflächen; mit `phone` zeigt nur die aktive ihren Namen und ist breiter. */
  function setup(phone = false) {
    document.body.innerHTML = '<nav><button class="active"><svg></svg><span></span></button><button><svg></svg><span></span></button></nav>';
    box = document.querySelector('nav');
    [a, b] = box.children;
    layout(phone);
  }
  function layout(phone) {
    place(box, 100, 10, 200);
    let x = 105;
    for (const btn of [a, b]) {
      const on = phone && btn.classList.contains('active'), width = on ? 100 : 46;
      place(btn, x, 15, width);
      place(btn.children[0], x + (on ? 15 : 12.5), 20, 21);
      place(btn.children[1], x + 43, 20, on ? 42 : 0);
      x += width + 4;
    }
  }
  const choose = (btn, phone = false) => glide(() => box, () => { a.classList.toggle('active', btn === a); b.classList.toggle('active', btn === b); layout(phone); });
  const mark = () => box.querySelector('.glide');

  it('moves the mark from the old to the new button and cleans up', () => {
    setup();
    choose(b);
    expect([box.className, box.firstChild, mark().getAttribute('aria-hidden')]).toEqual(['is-gliding', mark(), 'true']);
    expect(of(mark())[0].frames).toEqual([{ transform: 'translate(5px, 5px)' }, { transform: 'translate(55px, 5px)' }]);
    runs[0].onfinish();
    expect(box.outerHTML).toBe('<nav><button class=""><svg></svg><span></span></button><button class="active"><svg></svg><span></span></button></nav>');
  });

  it('keeps widths and content in step when the buttons resize', () => {
    setup(true);
    choose(b, true);
    expect(of(mark())[0].frames.map(f => f.width)).toEqual(['100px', '100px']);
    expect(of(a)[0].frames).toEqual([{ width: '100px' }, { width: '46px' }]);
    expect(of(b)[0].frames).toEqual([{ width: '46px' }, { width: '100px' }]);
    // Bei 100 px läge das Symbol zentriert bei 39,5 statt bei 15.
    expect(of(a.children[0])[0].frames).toEqual([{ left: '-24.5px' }, { left: '0px' }]);
    expect(of(b.children[0])[0].frames).toEqual([{ left: '24.5px' }, { left: '0px' }]);
    expect(of(b.children[1]).map(r => Object.keys(r.frames[0])[0])).toEqual(['left', 'opacity']);
    expect(a.children[1].className).toBe('is-leaving');
    expect(new Set(runs.map(r => r.options.duration)).size).toBe(1);
    runs[0].onfinish();
    expect(runs.every(r => r.cancelled)).toBe(true);
    expect(a.children[1].outerHTML).toBe('<span class=""></span>');
  });

  it('continues from the current place when interrupted', () => {
    setup();
    choose(b);
    const first = mark();
    place(first, 130, 15, 46);
    choose(a);
    expect(box.querySelectorAll('.glide')).toHaveLength(1);
    expect(mark()).not.toBe(first);
    expect(of(mark())[0].frames[0].transform).toBe('translate(30px, 5px)');
  });

  it('works when the change replaces the container', () => {
    setup();
    const old = box;
    glide(() => box, () => { setup(); a.className = ''; b.className = 'active'; });
    expect(box).not.toBe(old);
    expect(of(mark())).toHaveLength(1);
  });

  it('only runs the change when nothing should move', () => {
    setup();
    choose(a);
    expect(runs).toEqual([]);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    choose(b);
    expect([runs, mark(), b.className]).toEqual([[], null, 'active']);
    vi.stubGlobal('matchMedia', undefined);
    const change = vi.fn();
    glide(() => null, change);
    rects.clear(); // verborgen
    glide(() => box, change);
    delete Element.prototype.animate;
    glide(() => box, change);
    expect(change).toHaveBeenCalledTimes(3);
    expect(runs).toEqual([]);
  });
});

describe('flip', () => {
  let list;
  const draw = (...items) => () => {
    list.innerHTML = items.map(([id]) => `<i id="${id}"></i>`).join('');
    items.forEach(([id, top, left = 0]) => place(document.getElementById(id), left, top, 100));
  };
  const move = (render, options) => flip(list, 'i', el => el.id, render, options);
  const starts = () => runs.filter(r => !r.cancelled).map(r => [r.el.id, r.frames[0].opacity, r.frames[0].translate]);
  beforeEach(() => { document.body.innerHTML = '<div></div>'; list = document.querySelector('div'); place(list, 0, 0, 300, 600); });

  it('stays still when nothing moved', () => {
    draw(['a', 0], ['b', 50])();
    move(draw(['a', 0], ['b', 50]));
    expect(runs).toEqual([]);
  });

  it('moves known items, fades in new ones with a capped delay', () => {
    draw(['a', 0], ['b', 50])();
    move(draw(['b', 0], ['a', 50, 20], ...Array.from({ length: 9 }, (_, i) => [`n${i}`, 100])));
    expect(starts().slice(0, 3)).toEqual([['b', 1, '0px 50px'], ['a', 1, '-20px -50px'], ['n0', .4, '0px 10px']]);
    expect(runs.at(-1).options.delay).toBe(150);
  });

  it('shortens long ways and skips items far outside the window', () => {
    draw(['a', 0], ['b', 5000], ['c', 9000])();
    move(draw(['b', 0], ['a', 5000], ['c', 8900]));
    expect(starts()).toEqual([['b', .4, '0px 24px']]);
  });

  it('only fades when the view changes and not while the panel slides in', () => {
    draw(['a', 0])();
    move(draw(['a', 50]), { enter: true });
    expect(starts()).toEqual([['a', .4, '0px 10px']]);
    runs = [];
    slideIn(document.body, { x: 14 });
    move(draw(['a', 0]));
    expect(runs.map(r => r.el)).toEqual([document.body]);
    runs[0].onfinish();
  });

  it('does not add up the ways of nested items', () => {
    const nested = top => () => {
      list.innerHTML = '<i id="outer"><i id="inner"></i></i>';
      place(document.getElementById('outer'), 0, top, 100);
      place(document.getElementById('inner'), 0, top + 5, 100);
    };
    nested(0)();
    move(nested(60));
    expect(starts()).toEqual([['outer', 1, '0px -60px']]);
  });

  it('stops running moves when called again', () => {
    draw(['a', 0])();
    move(draw(['a', 50]));
    place(document.getElementById('a'), 0, 20, 100); // unterwegs
    document.getElementById('a').style.opacity = '.6';
    move(draw(['a', 0]));
    expect(runs[0].cancelled).toBe(true);
    expect(starts()).toEqual([['a', .6, '0px 20px']]);
  });
});

describe('expand', () => {
  let el;
  beforeEach(() => {
    document.body.innerHTML = '<div hidden style="height:80px"></div>';
    el = document.querySelector('div');
    place(document.body, 0, 0, 300, 300);
    place(el, 0, 0, 300, 80);
  });
  const ways = () => of(el).map(r => r.frames.map(f => px(f.height)));

  it('opens at once and hides only at the end', () => {
    expand(el, true);
    expect([el.hidden, el.className, ways()]).toEqual([false, 'is-folding', [[0, 80]]]);
    of(el)[0].onfinish();
    expect(el.className).toBe('');
    const done = vi.fn();
    expand(el, false, done);
    expect([el.hidden, ways(), done.mock.calls.length]).toEqual([false, [[80, 0]], 0]);
    of(el)[0].onfinish();
    expect([el.hidden, el.className, done.mock.calls.length]).toEqual([true, '', 1]);
  });

  it('can be reversed on the way', () => {
    el.hidden = false;
    const done = vi.fn();
    expand(el, false, done);
    expand(el, true);
    expect(runs[0].cancelled).toBe(true);
    expect([el.hidden, done.mock.calls.length]).toEqual([false, 0]);
  });

  it('sets hidden directly without animations', () => {
    delete Element.prototype.animate;
    const done = vi.fn();
    expand(el, true, done);
    expect(el.hidden).toBe(false);
    expand(el, false, done);
    expect([el.hidden, done.mock.calls.length]).toEqual([true, 2]);
  });

  it('follows a new content height', () => {
    el.hidden = false;
    resize(el, () => { el.style.height = '200px'; });
    expect(ways()).toEqual([[80, 200]]);
    resize(el, () => {});
    expect(of(el)).toEqual([]);
  });
});

it('plays nothing with reduced motion', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  expect(play(document.body, [], {})).toBeNull();
  expect(runs).toEqual([]);
});
