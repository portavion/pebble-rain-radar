#include "splash.h"

#include <stdlib.h>
#include <string.h>

#define SPLASH_W 200
#define SPLASH_H 228
#define SPLASH_MAP_CENTER_X 100
#define SPLASH_MAP_CENTER_Y 100
#define SPLASH_FRAME_MS 33
#define SPLASH_SLOW_HINT_MS 2200
#define SPLASH_PERSIST_KEY 0x5252414E

typedef enum {
  SPLASH_CLOUD = 0,
  SPLASH_RADAR = 1,
  SPLASH_UMBRELLA = 2,
  SPLASH_COUNT = 3
} SplashVariant;

typedef enum {
  SPLASH_IDLE = 0,
  SPLASH_INTRO,
  SPLASH_LOOP,
  SPLASH_EXIT,
  SPLASH_DONE
} SplashPhase;

static const int32_t MIN_INTRO_MS[SPLASH_COUNT] = {650, 700, 720};
static const int32_t EXIT_DUR_MS[SPLASH_COUNT] = {340, 360, 360};

static Layer *s_layer;
static AppTimer *s_timer;
static SplashVariant s_variant = SPLASH_CLOUD;
static SplashPhase s_phase = SPLASH_IDLE;
static bool s_ready;
static int32_t s_elapsed_ms;
static int32_t s_exit_elapsed_ms;

// Reusable polygon buffers to avoid per-frame allocations during 30fps redraws.
#define UMB_CANOPY_PTS 24
#define UMB_CENTER_PTS 12
static GPoint s_drop_pts[3];
static GPath *s_drop_path;
static GPoint s_canopy_pts[UMB_CANOPY_PTS];
static GPath *s_canopy_path;
static GPoint s_center_pts[UMB_CENTER_PTS];
static GPath *s_center_path;

static int32_t clamp_i32(int32_t v, int32_t lo, int32_t hi) {
  if (v < lo) {
    return lo;
  }
  if (v > hi) {
    return hi;
  }
  return v;
}

static int32_t isqrt_u32(uint32_t n) {
  uint32_t x = n;
  uint32_t y = (x + 1u) >> 1;
  while (y < x) {
    x = y;
    y = (x + n / x) >> 1;
  }
  return (int32_t)x;
}

static int32_t ease_in_cubic(int32_t t1024) {
  int32_t t = clamp_i32(t1024, 0, 1024);
  int64_t t3 = (int64_t)t * t * t;
  return (int32_t)(t3 >> 20);
}

static int32_t ease_out_cubic(int32_t t1024) {
  int32_t u = 1024 - clamp_i32(t1024, 0, 1024);
  int64_t u3 = (int64_t)u * u * u;
  return 1024 - (int32_t)(u3 >> 20);
}

static int32_t ease_out_back(int32_t t1024) {
  int32_t t = clamp_i32(t1024, 0, 1024);
  int64_t u = (int64_t)t - 1024;
  // Overshoot curve matching c1 = 1.85, c3 = 2.85 in 10-bit fixed point.
  int64_t term3 = (2918 * u * u * u) >> 20;
  int64_t term2 = (1894 * u * u) >> 10;
  return (int32_t)(1024 + term3 + term2);
}

static int32_t progress_1024(int32_t elapsed, int32_t start, int32_t dur) {
  if (elapsed <= start) {
    return 0;
  }
  if (elapsed >= start + dur) {
    return 1024;
  }
  return ((elapsed - start) * 1024) / dur;
}

static void draw_title(GContext *ctx, int y, GColor color, bool show_hint) {
  graphics_context_set_text_color(ctx, color);
  graphics_draw_text(
    ctx,
    "Rainradar",
    fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
    GRect(10, y, SPLASH_W - 20, 28),
    GTextOverflowModeTrailingEllipsis,
    GTextAlignmentCenter,
    NULL
  );
  if (show_hint) {
    graphics_draw_text(
      ctx,
      "Fetching radar...",
      fonts_get_system_font(FONT_KEY_GOTHIC_14),
      GRect(10, y + 26, SPLASH_W - 20, 18),
      GTextOverflowModeTrailingEllipsis,
      GTextAlignmentCenter,
      NULL
    );
  }
}

static void draw_teardrop(GContext *ctx, int cx, int cy, int r, GColor fill) {
  if (r < 2 || !s_drop_path) {
    return;
  }
  int r_out = r + 3;
  int body_y = cy + (r / 2);

  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_circle(ctx, GPoint(cx, body_y), (uint16_t)r_out);
  s_drop_pts[0] = GPoint(cx, cy - (r_out * 3) / 2);
  s_drop_pts[1] = GPoint(cx - r_out, body_y - 1);
  s_drop_pts[2] = GPoint(cx + r_out, body_y - 1);
  gpath_draw_filled(ctx, s_drop_path);

  graphics_context_set_fill_color(ctx, fill);
  graphics_fill_circle(ctx, GPoint(cx, body_y), (uint16_t)r);
  s_drop_pts[0] = GPoint(cx, cy - (r * 3) / 2);
  s_drop_pts[1] = GPoint(cx - r + 1, body_y);
  s_drop_pts[2] = GPoint(cx + r - 1, body_y);
  gpath_draw_filled(ctx, s_drop_path);
}

static void draw_cloud_shape(GContext *ctx, int cx, int cy, int32_t scale1024) {
  if (scale1024 <= 40) {
    return;
  }
  int lx = cx - (22 * scale1024) / 1024;
  int ly = cy + (5 * scale1024) / 1024;
  int lr = (16 * scale1024) / 1024;

  int mx = cx - (3 * scale1024) / 1024;
  int my = cy - (10 * scale1024) / 1024;
  int mr = (22 * scale1024) / 1024;

  int rx = cx + (21 * scale1024) / 1024;
  int ry = cy + (4 * scale1024) / 1024;
  int rr = (17 * scale1024) / 1024;

  int flat_y = cy + (21 * scale1024) / 1024;
  int outline = 4;

  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_circle(ctx, GPoint(lx, ly), (uint16_t)(lr + outline));
  graphics_fill_circle(ctx, GPoint(mx, my), (uint16_t)(mr + outline));
  graphics_fill_circle(ctx, GPoint(rx, ry), (uint16_t)(rr + outline));
  graphics_fill_rect(
    ctx,
    GRect(lx, cy - (4 * scale1024) / 1024, rx - lx, (flat_y + outline) - (cy - (4 * scale1024) / 1024)),
    0,
    GCornerNone
  );

  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_circle(ctx, GPoint(lx, ly), (uint16_t)lr);
  graphics_fill_circle(ctx, GPoint(mx, my), (uint16_t)mr);
  graphics_fill_circle(ctx, GPoint(rx, ry), (uint16_t)rr);
  graphics_fill_rect(
    ctx,
    GRect(lx, cy - (4 * scale1024) / 1024, rx - lx, flat_y - (cy - (4 * scale1024) / 1024)),
    0,
    GCornerNone
  );

  int shadow_h = (5 * scale1024) / 1024;
  if (shadow_h >= 2) {
    graphics_context_set_fill_color(ctx, GColorLightGray);
    graphics_fill_rect(
      ctx,
      GRect(lx - lr / 3, flat_y - shadow_h, (rx - lx) + (lr + rr) / 3, shadow_h),
      2,
      GCornersBottom
    );
  }
}

static void draw_splash_cloud(GContext *ctx) {
  int32_t exit_t = s_phase == SPLASH_EXIT
                     ? progress_1024(s_exit_elapsed_ms, 0, EXIT_DUR_MS[SPLASH_CLOUD])
                     : 0;
  int slide_y = -((SPLASH_H * ease_in_cubic(exit_t)) / 1024);

  graphics_context_set_fill_color(ctx, GColorVividCerulean);
  graphics_fill_rect(ctx, GRect(0, slide_y, SPLASH_W, SPLASH_H), 0, GCornerNone);
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, GRect(0, slide_y + SPLASH_H - 3, SPLASH_W, 3), 0, GCornerNone);

  int32_t pop = ease_out_back(progress_1024(s_elapsed_ms, 0, 380));
  int32_t scale = (pop * 1150) / 1024;
  int bob = 0;
  if (s_elapsed_ms > 380) {
    int32_t ang = ((s_elapsed_ms - 380) * TRIG_MAX_ANGLE) / 1500;
    bob = (sin_lookup(ang) * 3) / TRIG_MAX_RATIO;
  }
  draw_cloud_shape(ctx, SPLASH_W / 2, 86 + bob + slide_y, scale);

  if (s_elapsed_ms > 240) {
    int i;
    for (i = 0; i < 3; i++) {
      int32_t local = (s_elapsed_ms - 240 + i * 180) % 540;
      int dy = 118 + (local * 36) / 540 + slide_y;
      int32_t sc = 1024;
      if (local < 108) {
        sc = (local * 1024) / 108;
      } else if (local > 432) {
        sc = ((540 - local) * 1024) / 108;
      }
      int r = (5 * sc) / 1024;
      if (r >= 2) {
        draw_teardrop(ctx, SPLASH_W / 2 + (i - 1) * 26, dy, r, GColorWhite);
      }
    }
  }

  if (s_elapsed_ms > 120) {
    bool show_hint = !s_ready && s_elapsed_ms > SPLASH_SLOW_HINT_MS;
    draw_title(ctx, 174 + slide_y, GColorBlack, show_hint);
  }
}

static void fill_iris_mask_outside(GContext *ctx, int cx, int cy, int radius) {
  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return;
  }
  uint32_t r2 = (uint32_t)radius * (uint32_t)radius;
  int y;
  for (y = 0; y < SPLASH_H; y++) {
    GBitmapDataRowInfo info = gbitmap_get_data_row_info(fb, (uint16_t)y);
    int min_x = info.min_x;
    int max_x = info.max_x + 1;
    int dy = y - cy;
    uint32_t dy2 = (uint32_t)(dy * dy);
    if (dy2 >= r2) {
      if (max_x > min_x) {
        memset(info.data + min_x, GColorOxfordBlueARGB8, (size_t)(max_x - min_x));
      }
      continue;
    }
    int hw = isqrt_u32(r2 - dy2);
    int left_end = cx - hw;
    if (left_end > max_x) {
      left_end = max_x;
    }
    if (left_end > min_x) {
      memset(info.data + min_x, GColorOxfordBlueARGB8, (size_t)(left_end - min_x));
    }
    int right_start = cx + hw;
    if (right_start < min_x) {
      right_start = min_x;
    }
    if (max_x > right_start) {
      memset(info.data + right_start, GColorOxfordBlueARGB8, (size_t)(max_x - right_start));
    }
  }
  graphics_release_frame_buffer(ctx, fb);
}

static void draw_splash_radar(GContext *ctx) {
  const int cx = SPLASH_MAP_CENTER_X;
  const int cy = SPLASH_MAP_CENTER_Y;

  if (s_phase == SPLASH_EXIT) {
    int32_t exit_t = progress_1024(s_exit_elapsed_ms, 0, EXIT_DUR_MS[SPLASH_RADAR]);
    int iris_r = 4 + (164 * ease_in_cubic(exit_t)) / 1024;
    fill_iris_mask_outside(ctx, cx, cy, iris_r);

    static const int RINGS[3] = {28, 56, 84};
    graphics_context_set_stroke_color(ctx, GColorCobaltBlue);
    graphics_context_set_stroke_width(ctx, 2);
    int i;
    for (i = 0; i < 3; i++) {
      if (RINGS[i] > iris_r + 2) {
        graphics_draw_circle(ctx, GPoint(cx, cy), (uint16_t)RINGS[i]);
      }
    }

    graphics_context_set_stroke_color(ctx, GColorCyan);
    graphics_context_set_stroke_width(ctx, 4);
    graphics_draw_circle(ctx, GPoint(cx, cy), (uint16_t)iris_r);

    if (iris_r < 92) {
      draw_title(ctx, 192, GColorCeleste, false);
    }
    return;
  }

  graphics_context_set_fill_color(ctx, GColorOxfordBlue);
  graphics_fill_rect(ctx, GRect(0, 0, SPLASH_W, SPLASH_H), 0, GCornerNone);

  int32_t ring_p = ease_out_back(progress_1024(s_elapsed_ms, 0, 320));
  int outer_r = clamp_i32((84 * ring_p) / 1024, 4, 94);

  // Rotating radar sweep wedge (0 is 12 o'clock, clockwise in Pebble trig).
  int32_t sweep_ang = (s_elapsed_ms * TRIG_MAX_ANGLE) / 700;
  int32_t wedge_span = DEG_TO_TRIGANGLE(48);
  GRect outer_rect = GRect(cx - outer_r, cy - outer_r, outer_r * 2, outer_r * 2);
  graphics_context_set_fill_color(ctx, GColorDukeBlue);
  graphics_fill_radial(
    ctx,
    outer_rect,
    GOvalScaleModeFitCircle,
    (uint16_t)outer_r,
    sweep_ang - wedge_span,
    sweep_ang
  );
  graphics_context_set_fill_color(ctx, GColorCobaltBlue);
  graphics_fill_radial(
    ctx,
    outer_rect,
    GOvalScaleModeFitCircle,
    (uint16_t)outer_r,
    sweep_ang - DEG_TO_TRIGANGLE(16),
    sweep_ang
  );

  graphics_context_set_stroke_color(ctx, GColorCobaltBlue);
  graphics_context_set_stroke_width(ctx, 2);
  static const int RINGS[3] = {28, 56, 84};
  int i;
  for (i = 0; i < 3; i++) {
    int r = (RINGS[i] * ring_p) / 1024;
    if (r > 1) {
      graphics_draw_circle(ctx, GPoint(cx, cy), (uint16_t)r);
    }
  }
  graphics_context_set_stroke_width(ctx, 1);
  graphics_draw_line(ctx, GPoint(cx - outer_r, cy), GPoint(cx + outer_r, cy));
  graphics_draw_line(ctx, GPoint(cx, cy - outer_r), GPoint(cx, cy + outer_r));

  int beam_x = cx + (sin_lookup(sweep_ang) * outer_r) / TRIG_MAX_RATIO;
  int beam_y = cy - (cos_lookup(sweep_ang) * outer_r) / TRIG_MAX_RATIO;
  graphics_context_set_stroke_color(ctx, GColorCyan);
  graphics_context_set_stroke_width(ctx, 3);
  graphics_draw_line(ctx, GPoint(cx, cy), GPoint(beam_x, beam_y));

  if (s_elapsed_ms > 180) {
    static const struct {
      int deg;
      int dist;
      uint8_t argb;
    } BLIPS[3] = {
      {50, 46, GColorYellowARGB8},
      {155, 62, GColorVividCeruleanARGB8},
      {245, 40, GColorCelesteARGB8},
    };
    int32_t sweep_norm = sweep_ang % TRIG_MAX_ANGLE;
    if (sweep_norm < 0) {
      sweep_norm += TRIG_MAX_ANGLE;
    }
    for (i = 0; i < 3; i++) {
      int32_t b_ang = DEG_TO_TRIGANGLE(BLIPS[i].deg);
      int32_t diff = sweep_norm - b_ang;
      if (diff < 0) {
        diff += TRIG_MAX_ANGLE;
      }
      int32_t max_diff = DEG_TO_TRIGANGLE(140);
      if (diff < max_diff) {
        int32_t fade = ((max_diff - diff) * 1024) / max_diff;
        int br = 2 + (4 * fade) / 1024;
        int bx = cx + (sin_lookup(b_ang) * BLIPS[i].dist) / TRIG_MAX_RATIO;
        int by = cy - (cos_lookup(b_ang) * BLIPS[i].dist) / TRIG_MAX_RATIO;
        graphics_context_set_fill_color(ctx, (GColor){.argb = BLIPS[i].argb});
        graphics_fill_circle(ctx, GPoint(bx, by), (uint16_t)br);
      }
    }
  }

  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_circle(ctx, GPoint(cx, cy), 4);

  bool show_hint = !s_ready && s_elapsed_ms > SPLASH_SLOW_HINT_MS;
  draw_title(ctx, 192 - (show_hint ? 12 : 0), GColorCeleste, show_hint);
}

static void build_umbrella_paths(int cx, int base_y, int rx, int ry, int scallop_h) {
  int apex_y = base_y - ry;
  int i;
  for (i = 0; i <= 12; i++) {
    int32_t ang = DEG_TO_TRIGANGLE(270 + i * 15);
    int px = cx + (sin_lookup(ang) * rx) / TRIG_MAX_RATIO;
    int py = base_y - (cos_lookup(ang) * ry) / TRIG_MAX_RATIO;
    s_canopy_pts[i] = GPoint(px, py);
  }
  int x_m2 = cx + rx / 3;
  int x_m1 = cx - rx / 3;
  int x_l = cx - rx;
  int x_r = cx + rx;
  s_canopy_pts[13] = GPoint((x_r * 3 + x_m2) / 4, base_y - (scallop_h * 3) / 4);
  s_canopy_pts[14] = GPoint((x_r + x_m2) / 2, base_y - scallop_h);
  s_canopy_pts[15] = GPoint((x_r + x_m2 * 3) / 4, base_y - (scallop_h * 3) / 4);
  s_canopy_pts[16] = GPoint(x_m2, base_y);

  s_canopy_pts[17] = GPoint((x_m2 * 3 + x_m1) / 4, base_y - (scallop_h * 3) / 4);
  s_canopy_pts[18] = GPoint(cx, base_y - scallop_h);
  s_canopy_pts[19] = GPoint((x_m2 + x_m1 * 3) / 4, base_y - (scallop_h * 3) / 4);
  s_canopy_pts[20] = GPoint(x_m1, base_y);

  s_canopy_pts[21] = GPoint((x_m1 * 3 + x_l) / 4, base_y - (scallop_h * 3) / 4);
  s_canopy_pts[22] = GPoint((x_m1 + x_l) / 2, base_y - scallop_h);
  s_canopy_pts[23] = GPoint((x_m1 + x_l * 3) / 4, base_y - (scallop_h * 3) / 4);

  s_center_pts[0] = GPoint(cx, apex_y);
  s_center_pts[1] = GPoint(cx - (rx * 16) / 100, apex_y + (ry * 28) / 100);
  s_center_pts[2] = GPoint(cx - (rx * 28) / 100, apex_y + (ry * 62) / 100);
  s_center_pts[3] = GPoint(x_m1, base_y);
  s_center_pts[4] = GPoint((x_m2 + x_m1 * 3) / 4, base_y - (scallop_h * 3) / 4);
  s_center_pts[5] = GPoint(cx, base_y - scallop_h);
  s_center_pts[6] = GPoint((x_m2 * 3 + x_m1) / 4, base_y - (scallop_h * 3) / 4);
  s_center_pts[7] = GPoint(x_m2, base_y);
  s_center_pts[8] = GPoint(cx + (rx * 28) / 100, apex_y + (ry * 62) / 100);
  s_center_pts[9] = GPoint(cx + (rx * 16) / 100, apex_y + (ry * 28) / 100);
  s_center_pts[10] = GPoint(cx, apex_y);
  s_center_pts[11] = GPoint(cx, apex_y);
}

static void draw_splash_umbrella(GContext *ctx) {
  int32_t exit_t = s_phase == SPLASH_EXIT
                     ? progress_1024(s_exit_elapsed_ms, 0, EXIT_DUR_MS[SPLASH_UMBRELLA])
                     : 0;
  int slide_y = -((SPLASH_H * ease_in_cubic(exit_t)) / 1024);

  graphics_context_set_fill_color(ctx, GColorVividCerulean);
  graphics_fill_rect(ctx, GRect(0, slide_y, SPLASH_W, SPLASH_H), 0, GCornerNone);
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, GRect(0, slide_y + SPLASH_H - 3, SPLASH_W, 3), 0, GCornerNone);

  int32_t rise = ease_out_cubic(progress_1024(s_elapsed_ms, 0, 210));
  int32_t open = 225 + (799 * ease_out_back(progress_1024(s_elapsed_ms, 120, 300))) / 1024;
  open = clamp_i32(open, 180, 1180);

  int bob = 0;
  if (s_elapsed_ms > 420) {
    int32_t ang = ((s_elapsed_ms - 420) * TRIG_MAX_ANGLE) / 1600;
    bob = (sin_lookup(ang) * 2) / TRIG_MAX_RATIO;
  }

  int cx = SPLASH_W / 2;
  int uy = 114 + ((1024 - rise) * 62) / 1024 + bob + slide_y;
  int rx = clamp_i32((46 * open) / 1024, 9, 54);
  int ry = (36 * (737 + (287 * clamp_i32(open, 0, 1024)) / 1024)) / 1024;
  int base_y = uy + 2;
  int apex_y = base_y - ry;
  int scallop_h = (8 * clamp_i32(open - 205, 0, 819)) / 819;

  if (s_elapsed_ms > 220) {
    static const int COLS[3] = {-30, 0, 30};
    int i;
    for (i = 0; i < 3; i++) {
      if (s_elapsed_ms < 220 + i * 90) {
        continue;
      }
      int dx = COLS[i];
      int32_t local = (s_elapsed_ms - 180 + i * 205) % 620;
      int eff_dx = clamp_i32(dx, -(rx * 9) / 10, (rx * 9) / 10);
      int32_t rad_sq = (int32_t)rx * rx - (int32_t)eff_dx * eff_dx;
      int dome_h = rad_sq > 0 ? (ry * isqrt_u32((uint32_t)rad_sq)) / rx : 0;
      int dome_y = base_y - dome_h - 8;
      int start_y = 18 + slide_y;

      if (local < 446) {
        int32_t fall_p = (local * 1024) / 446;
        int y = start_y + ((dome_y - start_y) * ease_in_cubic(fall_p)) / 1024;
        int r = fall_p < 154 ? clamp_i32((5 * fall_p) / 154, 2, 5) : 5;
        draw_teardrop(ctx, cx + dx, y, r, GColorWhite);
      } else {
        int32_t sp = ((local - 446) * 1024) / 174;
        int spread = (13 * sp) / 1024;
        int arc_y = -(sin_lookup((sp * (TRIG_MAX_ANGLE / 2)) / 1024) * 9) / TRIG_MAX_RATIO;
        int r = clamp_i32((3 * (1024 - sp)) / 1024, 1, 3);
        int dir;
        for (dir = -1; dir <= 1; dir += 2) {
          GPoint pt = GPoint(cx + dx + dir * spread, dome_y + 4 + arc_y);
          graphics_context_set_fill_color(ctx, GColorBlack);
          graphics_fill_circle(ctx, pt, (uint16_t)(r + 2));
          graphics_context_set_fill_color(ctx, GColorWhite);
          graphics_fill_circle(ctx, pt, (uint16_t)r);
        }
      }
    }
  }

  graphics_context_set_stroke_color(ctx, GColorBlack);
  graphics_context_set_stroke_width(ctx, 4);
  graphics_draw_line(ctx, GPoint(cx, apex_y - 7), GPoint(cx, apex_y + 2));
  graphics_draw_line(ctx, GPoint(cx, base_y - 2), GPoint(cx, uy + 34));
  GRect hook_rect = GRect(cx - 14, uy + 27, 14, 14);
  graphics_draw_arc(
    ctx,
    hook_rect,
    GOvalScaleModeFitCircle,
    DEG_TO_TRIGANGLE(90),
    DEG_TO_TRIGANGLE(270)
  );
  graphics_context_set_stroke_color(ctx, GColorChromeYellow);
  graphics_context_set_stroke_width(ctx, 2);
  graphics_draw_line(ctx, GPoint(cx, uy + 27), GPoint(cx, uy + 34));
  graphics_draw_arc(
    ctx,
    hook_rect,
    GOvalScaleModeFitCircle,
    DEG_TO_TRIGANGLE(90),
    DEG_TO_TRIGANGLE(270)
  );

  if (s_canopy_path && s_center_path) {
    build_umbrella_paths(cx, base_y, rx, ry, scallop_h);

    graphics_context_set_fill_color(ctx, GColorSunsetOrange);
    gpath_draw_filled(ctx, s_canopy_path);

    graphics_context_set_fill_color(ctx, GColorWhite);
    gpath_draw_filled(ctx, s_center_path);

    if (open > 360) {
      graphics_context_set_stroke_color(ctx, GColorBlack);
      graphics_context_set_stroke_width(ctx, 2);
      graphics_draw_line(ctx, s_center_pts[0], s_center_pts[1]);
      graphics_draw_line(ctx, s_center_pts[1], s_center_pts[2]);
      graphics_draw_line(ctx, s_center_pts[2], s_center_pts[3]);
      graphics_draw_line(ctx, s_center_pts[0], s_center_pts[9]);
      graphics_draw_line(ctx, s_center_pts[9], s_center_pts[8]);
      graphics_draw_line(ctx, s_center_pts[8], s_center_pts[7]);
    }

    graphics_context_set_stroke_color(ctx, GColorBlack);
    graphics_context_set_stroke_width(ctx, 4);
    gpath_draw_outline(ctx, s_canopy_path);
  }

  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_circle(ctx, GPoint(cx, apex_y), 3);

  if (s_elapsed_ms > 140) {
    bool show_hint = !s_ready && s_elapsed_ms > SPLASH_SLOW_HINT_MS;
    draw_title(ctx, 174 + slide_y, GColorBlack, show_hint);
  }
}

static void splash_update(Layer *layer, GContext *ctx) {
  (void)layer;
  if (s_phase == SPLASH_IDLE || s_phase == SPLASH_DONE) {
    return;
  }
  graphics_context_set_antialiased(ctx, true);
  if (s_variant == SPLASH_CLOUD) {
    draw_splash_cloud(ctx);
  } else if (s_variant == SPLASH_RADAR) {
    draw_splash_radar(ctx);
  } else {
    draw_splash_umbrella(ctx);
  }
}

static void stop_timer(void) {
  if (s_timer) {
    app_timer_cancel(s_timer);
    s_timer = NULL;
  }
}

static void finish_splash(void) {
  stop_timer();
  s_phase = SPLASH_DONE;
  if (s_layer) {
    layer_set_hidden(s_layer, true);
    layer_mark_dirty(s_layer);
  }
}

static void splash_tick(void *context) {
  (void)context;
  s_timer = NULL;
  if (s_phase == SPLASH_IDLE || s_phase == SPLASH_DONE) {
    return;
  }

  s_elapsed_ms += SPLASH_FRAME_MS;
  if (s_phase == SPLASH_INTRO) {
    if (s_elapsed_ms >= MIN_INTRO_MS[s_variant]) {
      if (s_ready) {
        s_phase = SPLASH_EXIT;
        s_exit_elapsed_ms = 0;
      } else {
        s_phase = SPLASH_LOOP;
      }
    }
  } else if (s_phase == SPLASH_LOOP) {
    if (s_ready) {
      s_phase = SPLASH_EXIT;
      s_exit_elapsed_ms = 0;
    }
  } else if (s_phase == SPLASH_EXIT) {
    s_exit_elapsed_ms += SPLASH_FRAME_MS;
    if (s_exit_elapsed_ms >= EXIT_DUR_MS[s_variant]) {
      finish_splash();
      return;
    }
  }

  if (s_layer) {
    layer_mark_dirty(s_layer);
  }
  s_timer = app_timer_register(SPLASH_FRAME_MS, splash_tick, NULL);
}

static SplashVariant pick_variant(void) {
  int last = persist_exists(SPLASH_PERSIST_KEY) ? (int)persist_read_int(SPLASH_PERSIST_KEY) : -1;
  time_t sec = 0;
  uint16_t ms = 0;
  time_ms(&sec, &ms);
  uint32_t seed = (uint32_t)sec * 1000u + (uint32_t)ms;
  int pick;
  if (last >= 0 && last < SPLASH_COUNT) {
    pick = (last + 1 + (int)(seed % (SPLASH_COUNT - 1))) % SPLASH_COUNT;
  } else {
    pick = (int)(seed % SPLASH_COUNT);
  }
  persist_write_int(SPLASH_PERSIST_KEY, pick);
  return (SplashVariant)pick;
}

void splash_init(Layer *root_layer) {
  splash_deinit();
  s_variant = pick_variant();
  s_phase = SPLASH_INTRO;
  s_ready = false;
  s_elapsed_ms = 0;
  s_exit_elapsed_ms = 0;

  static const GPathInfo drop_info = {.num_points = 3, .points = s_drop_pts};
  static const GPathInfo canopy_info = {.num_points = UMB_CANOPY_PTS, .points = s_canopy_pts};
  static const GPathInfo center_info = {.num_points = UMB_CENTER_PTS, .points = s_center_pts};
  s_drop_path = gpath_create(&drop_info);
  s_canopy_path = gpath_create(&canopy_info);
  s_center_path = gpath_create(&center_info);

  s_layer = layer_create(GRect(0, 0, SPLASH_W, SPLASH_H));
  layer_set_update_proc(s_layer, splash_update);
  layer_add_child(root_layer, s_layer);
  s_timer = app_timer_register(SPLASH_FRAME_MS, splash_tick, NULL);
}

void splash_notify_ready(void) {
  s_ready = true;
  if (s_phase == SPLASH_LOOP) {
    s_phase = SPLASH_EXIT;
    s_exit_elapsed_ms = 0;
  }
}

void splash_dismiss_now(void) {
  finish_splash();
}

void splash_deinit(void) {
  stop_timer();
  s_phase = SPLASH_IDLE;
  s_ready = false;
  if (s_layer) {
    layer_destroy(s_layer);
    s_layer = NULL;
  }
  if (s_drop_path) {
    gpath_destroy(s_drop_path);
    s_drop_path = NULL;
  }
  if (s_canopy_path) {
    gpath_destroy(s_canopy_path);
    s_canopy_path = NULL;
  }
  if (s_center_path) {
    gpath_destroy(s_center_path);
    s_center_path = NULL;
  }
}
