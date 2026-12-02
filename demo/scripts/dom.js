// The two article hosts and the panes around them, which most of the demo
// reads or writes.
export const $ = (id) => document.getElementById(id);

export const native = document.getElementById("native");
export const enhanced = document.getElementById("enhanced");
export const panes = document.querySelector(".panes");
export const nativePane = native.closest(".pane");
export const enhancedPane = enhanced.closest(".pane");
