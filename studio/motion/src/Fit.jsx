import React, { useLayoutEffect, useRef } from 'react';

// Use the browser's real system font metrics. This also handles long unbroken words
// and Cyrillic fallback fonts without measuring the text again on each frame.
export function Fit({ children, width, maxSize, maxHeight, style }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const node = ref.current;
    // At mount the Remotion viewport can still be narrower than the video.
    // Measure against the known composition column, never its parent's
    // transient width. A zero-width box would reduce every line to 1px.
    let low = 18, high = maxSize;
    while (low < high) {
      const size = Math.ceil((low + high) / 2);
      node.style.fontSize = size + 'px';
      if (node.scrollHeight <= maxHeight && node.scrollWidth <= node.clientWidth) low = size;
      else high = size - 1;
    }
    node.style.fontSize = low + 'px';
  }, [children, width, maxHeight, maxSize]);
  return <div ref={ref} style={{ width, overflowWrap: 'anywhere', textWrap: 'balance', ...style }}>{children}</div>;
}
