use eframe::egui;
use egui::{pos2, Color32, CornerRadius, FontId, Rect, Stroke};

/// White (or any color) at an alpha, as a const (premultiplied).
pub(crate) const fn tint(r: u8, g: u8, b: u8, a: u8) -> Color32 {
    Color32::from_rgba_premultiplied(
        (r as u16 * a as u16 / 255) as u8,
        (g as u16 * a as u16 / 255) as u8,
        (b as u16 * a as u16 / 255) as u8,
        a,
    )
}

// ---- design tokens (from Sign In.dc.html) -----------------------------------
pub(crate) const DEEP_BG: Color32 = Color32::from_rgb(4, 16, 28); // #04101c
pub(crate) const TEXT: Color32 = Color32::WHITE;
pub(crate) const TEXT_DIM: Color32 = tint(255, 255, 255, 158); // white 62%
pub(crate) const KICKER_COL: Color32 = tint(255, 255, 255, 140); // white 55%
pub(crate) const ACCENT: Color32 = Color32::from_rgb(90, 184, 255); // #5ab8ff ("Ark")
pub(crate) const CARD_GLASS: Color32 = tint(6, 17, 30, 205); // rgba(6,17,30,.52)+blur → opaquer
pub(crate) const CARD_BORDER: Color32 = tint(255, 255, 255, 36); // white 14%
pub(crate) const CARD_TOPLINE: Color32 = tint(255, 255, 255, 26); // inset top highlight
const INPUT_BG: Color32 = tint(255, 255, 255, 20); // white 8%
pub(crate) const BTN_TOP: Color32 = Color32::from_rgb(43, 147, 239); // #2b93ef
pub(crate) const BTN_BOT: Color32 = Color32::from_rgb(15, 111, 208); // #0f6fd0
pub(crate) const ERR_COL: Color32 = Color32::from_rgb(255, 180, 168);
// Logo badge (light card so the mark reads on the dark scene).
const LOGO_CARD: Color32 = Color32::from_rgb(251, 254, 255);
const LOGO_INK: Color32 = Color32::from_rgb(24, 43, 64);
const LOGO_OCEAN: Color32 = Color32::from_rgb(0, 113, 208);
const LOGO_SOFT: Color32 = Color32::from_rgb(120, 180, 224);

pub(crate) const CARD_W: f32 = 400.0;
pub(crate) const CARD_MARGIN_X: f32 = 40.0;

// ---- small paint helpers ----------------------------------------------------

/// Vertical two-stop gradient over `rect`.
pub(crate) fn paint_vgrad(painter: &egui::Painter, rect: Rect, top: Color32, bottom: Color32) {
    let mut mesh = egui::Mesh::default();
    mesh.colored_vertex(rect.left_top(), top);
    mesh.colored_vertex(rect.right_top(), top);
    mesh.colored_vertex(rect.right_bottom(), bottom);
    mesh.colored_vertex(rect.left_bottom(), bottom);
    mesh.add_triangle(0, 1, 2);
    mesh.add_triangle(0, 2, 3);
    painter.add(egui::Shape::mesh(mesh));
}

fn lerp_color(a: Color32, b: Color32, t: f32) -> Color32 {
    let l = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t).round() as u8;
    Color32::from_rgba_unmultiplied(
        l(a.r(), b.r()),
        l(a.g(), b.g()),
        l(a.b(), b.b()),
        l(a.a(), b.a()),
    )
}

/// Pill (radius = height/2) filled with a vertical gradient — a fan mesh whose
/// outline traces the two end semicircles, vertex colors keyed to y.
pub(crate) fn paint_pill_gradient(painter: &egui::Painter, rect: Rect, top: Color32, bottom: Color32) {
    use std::f32::consts::{FRAC_PI_2, PI};
    let r = rect.height() * 0.5;
    let cr = pos2(rect.right() - r, rect.center().y);
    let cl = pos2(rect.left() + r, rect.center().y);
    let n = 24;
    let mut pts = Vec::with_capacity(2 * (n + 1));
    for i in 0..=n {
        let a = -FRAC_PI_2 + PI * i as f32 / n as f32;
        pts.push(pos2(cr.x + a.cos() * r, cr.y + a.sin() * r));
    }
    for i in 0..=n {
        let a = FRAC_PI_2 + PI * i as f32 / n as f32;
        pts.push(pos2(cl.x + a.cos() * r, cl.y + a.sin() * r));
    }
    let col_at = |y: f32| lerp_color(top, bottom, ((y - rect.top()) / rect.height()).clamp(0.0, 1.0));
    let mut mesh = egui::Mesh::default();
    mesh.colored_vertex(rect.center(), col_at(rect.center().y));
    for p in &pts {
        mesh.colored_vertex(*p, col_at(p.y));
    }
    let count = pts.len() as u32;
    for i in 0..count {
        mesh.add_triangle(0, 1 + i, 1 + (i + 1) % count);
    }
    painter.add(egui::Shape::mesh(mesh));
}

/// Paint the DesktopArk mark — the sailboat on a light rounded badge.
pub(crate) fn paint_logo(painter: &egui::Painter, rect: Rect) {
    use egui::{Shape, Stroke};
    painter.rect_filled(rect, CornerRadius::same(12), LOGO_CARD);
    let c = rect.center();
    let r = rect.width().min(rect.height()) * 0.5;

    let deck_y = c.y + r * 0.16;
    let hw = r * 0.60;

    // Hull: a trapezoid, narrower at the waterline.
    let hull = vec![
        pos2(c.x - hw, deck_y),
        pos2(c.x + hw, deck_y),
        pos2(c.x + hw * 0.5, deck_y + r * 0.46),
        pos2(c.x - hw * 0.5, deck_y + r * 0.46),
    ];
    painter.add(Shape::convex_polygon(hull, LOGO_INK, Stroke::NONE));

    // Mast + mainsail (right) + jib (left).
    let mast_x = c.x - r * 0.04;
    let mast_top = pos2(mast_x, deck_y - r * 0.92);
    painter.line_segment([pos2(mast_x, deck_y), mast_top], Stroke::new(2.0, LOGO_INK));
    let mainsail = vec![
        mast_top,
        pos2(c.x + hw * 0.66, deck_y - r * 0.06),
        pos2(mast_x + r * 0.05, deck_y - r * 0.06),
    ];
    painter.add(Shape::convex_polygon(mainsail, LOGO_OCEAN, Stroke::NONE));
    let jib = vec![
        mast_top,
        pos2(mast_x - r * 0.05, deck_y - r * 0.06),
        pos2(c.x - hw * 0.5, deck_y - r * 0.06),
    ];
    painter.add(Shape::convex_polygon(jib, LOGO_SOFT, Stroke::NONE));

    // A wave under the hull.
    let wy = deck_y + r * 0.64;
    painter.line_segment([pos2(c.x - hw, wy), pos2(c.x + hw, wy)], Stroke::new(2.0, LOGO_OCEAN));
}

/// Monospace, upper-case, letter-spaced label (the design's kicker style).
pub(crate) fn kicker_job(text: &str, size: f32, spacing: f32, color: Color32) -> egui::text::LayoutJob {
    let mut job = egui::text::LayoutJob::default();
    job.append(
        text,
        0.0,
        egui::TextFormat {
            font_id: FontId::monospace(size),
            color,
            extra_letter_spacing: spacing,
            ..Default::default()
        },
    );
    job
}

/// Build the dark glass visuals for the design.
fn brand_visuals() -> egui::Visuals {
    let r = CornerRadius::same(10);
    let mut v = egui::Visuals::dark();
    v.override_text_color = Some(TEXT);
    v.panel_fill = DEEP_BG;
    v.window_fill = DEEP_BG;
    v.extreme_bg_color = INPUT_BG; // TextEdit fill
    v.faint_bg_color = tint(255, 255, 255, 14);
    v.hyperlink_color = Color32::from_rgb(159, 210, 245); // #9fd2f5
    v.selection.bg_fill = tint(90, 184, 255, 70);
    v.selection.stroke = Stroke::new(1.0, ACCENT);
    v.window_stroke = Stroke::new(1.0, CARD_BORDER);

    v.widgets.noninteractive.corner_radius = r;
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0, CARD_BORDER);
    v.widgets.noninteractive.fg_stroke = Stroke::new(1.0, TEXT);

    v.widgets.inactive.corner_radius = r;
    v.widgets.inactive.bg_fill = INPUT_BG;
    v.widgets.inactive.weak_bg_fill = INPUT_BG;
    v.widgets.inactive.bg_stroke = Stroke::new(1.0, CARD_BORDER);
    v.widgets.inactive.fg_stroke = Stroke::new(1.0, tint(255, 255, 255, 220));

    v.widgets.hovered.corner_radius = r;
    v.widgets.hovered.bg_fill = tint(255, 255, 255, 34);
    v.widgets.hovered.weak_bg_fill = tint(255, 255, 255, 34);
    v.widgets.hovered.bg_stroke = Stroke::new(1.0, tint(255, 255, 255, 90));
    v.widgets.hovered.fg_stroke = Stroke::new(1.0, TEXT);

    v.widgets.active.corner_radius = r;
    v.widgets.active.bg_fill = BTN_BOT;
    v.widgets.active.weak_bg_fill = BTN_BOT;
    v.widgets.active.bg_stroke = Stroke::new(1.0, BTN_TOP);
    v.widgets.active.fg_stroke = Stroke::new(1.0, TEXT);

    v.widgets.open.corner_radius = r;
    v.widgets.open.bg_fill = tint(255, 255, 255, 20);
    v
}

pub(crate) fn apply_theme(ctx: &egui::Context) {
    ctx.options_mut(|o| o.theme_preference = egui::ThemePreference::Dark);
    ctx.set_visuals(brand_visuals());
    let mut style = (*ctx.global_style()).clone();
    style.spacing.item_spacing = egui::vec2(8.0, 9.0);
    style.spacing.button_padding = egui::vec2(12.0, 7.0);
    style.spacing.interact_size.y = 28.0;
    ctx.set_global_style(style);
}
