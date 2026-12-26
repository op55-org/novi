// A finger drawn over a page, for the walkthroughs of touch screens.

/** The steps a finger is drawn in, a frame apart, and the frames it rests before it is lifted. */
const STEPS = 12;
const REST = 6;

/**
 * Draws a finger `dy` pixels from a place of the window (up where it is
 * negative), and lifts it once it rests, so nothing glides on. Each touch
 * is sent as a screen tells it, and Chrome makes a scroll of them or the
 * page takes them: its one command for a whole swipe
 * (`Input.synthesizeScrollGesture`) moves nothing on Linux without a window.
 */
export async function drawFinger(page, { x, y }, dy) {
  const session = await page.context().newCDPSession(page);
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
  const touch = (type, ...touchPoints) =>
    session.send("Input.dispatchTouchEvent", { type, touchPoints });
  try {
    await touch("touchStart", { x, y });
    for (let step = 1; step <= STEPS; step++) {
      await touch("touchMove", { x, y: y + (dy * step) / STEPS });
      await frame();
    }
    for (let still = 0; still < REST; still++) await frame();
    await touch("touchEnd");
  } finally {
    await session.detach();
  }
}
