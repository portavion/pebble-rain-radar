#pragma once

#include <pebble.h>

/**
 * Initialize and start a random Pebble-style launch animation overlay
 * (Cloud Pop, Radar Iris Sweep, or Classic Red Umbrella) over `root_layer`.
 * Avoids repeating the same animation twice in a row via persistent storage.
 */
void splash_init(Layer *root_layer);

/**
 * Signal that the initial basemap and radar slot are ready to display.
 * Begins the smooth reveal transition once the minimum intro beat completes.
 */
void splash_notify_ready(void);

/**
 * Immediately dismiss the splash overlay (e.g. on Bluetooth disconnect or error).
 */
void splash_dismiss_now(void);

/**
 * Stop any active animation timer and destroy splash resources.
 */
void splash_deinit(void);
