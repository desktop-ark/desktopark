use eframe::egui;
use egui::{pos2, vec2, Color32, CornerRadius, FontId, Rect, Stroke};

use crate::app::Launcher;
use crate::theme::{
    kicker_job, paint_logo, paint_pill_gradient, tint, ACCENT, BTN_BOT, BTN_TOP, KICKER_COL, TEXT,
};

impl Launcher {
    /// The design's gradient pill CTA ("Sign in →"). Custom-painted: blue glow
    /// shadow, vertical-gradient pill, inset top highlight, hover lift.
    pub(crate) fn pill_button(ui: &mut egui::Ui, label: &str, arrow: bool) -> egui::Response {
        let h = 48.0;
        let (rect, resp) =
            ui.allocate_exact_size(vec2(ui.available_width(), h), egui::Sense::click());
        if ui.is_rect_visible(rect) {
            let hovered = resp.hovered();
            let rect = if hovered { rect.translate(vec2(0.0, -1.0)) } else { rect };
            let painter = ui.painter();

            let glow_a: u8 = if hovered { 140 } else { 115 };
            let shadow = egui::epaint::Shadow {
                offset: [0, if hovered { 12 } else { 8 }],
                blur: if hovered { 28 } else { 22 },
                spread: 0,
                color: Color32::from_rgba_unmultiplied(15, 111, 208, glow_a),
            };
            painter.add(shadow.as_shape(rect, CornerRadius::same((h * 0.5) as u8)));

            paint_pill_gradient(painter, rect, BTN_TOP, BTN_BOT);

            // inset 0 1px 0 rgba(255,255,255,0.28)
            let r = h * 0.5;
            painter.line_segment(
                [
                    pos2(rect.left() + r * 0.8, rect.top() + 1.0),
                    pos2(rect.right() - r * 0.8, rect.top() + 1.0),
                ],
                Stroke::new(1.0, tint(255, 255, 255, 71)),
            );

            let mut job = egui::text::LayoutJob::default();
            job.append(
                label,
                0.0,
                egui::TextFormat {
                    font_id: FontId::proportional(15.0),
                    color: TEXT,
                    ..Default::default()
                },
            );
            let galley = ui.painter().layout_job(job);
            // Painted arrow (egui's built-in fonts have no U+2192 glyph).
            let (arrow_w, gap) = if arrow { (11.0, 8.0) } else { (0.0, 0.0) };
            let pos = rect.center() - galley.size() * 0.5 - vec2((arrow_w + gap) * 0.5, 0.0);
            let text_right = pos.x + galley.size().x;
            painter.galley(pos, galley, TEXT);
            if arrow {
                let y = rect.center().y;
                let x0 = text_right + gap;
                let s = Stroke::new(1.6, TEXT);
                painter.line_segment([pos2(x0, y), pos2(x0 + arrow_w, y)], s);
                painter.line_segment([pos2(x0 + arrow_w, y), pos2(x0 + arrow_w - 4.0, y - 3.6)], s);
                painter.line_segment([pos2(x0 + arrow_w, y), pos2(x0 + arrow_w - 4.0, y + 3.6)], s);
            }
        }
        resp.on_hover_cursor(egui::CursorIcon::PointingHand)
    }

    /// Logo badge + two-tone wordmark, centered as one row.
    pub(crate) fn wordmark_row(ui: &mut egui::Ui) {
        let logo = 44.0;
        let gap = 12.0;
        let mut job = egui::text::LayoutJob::default();
        let fmt = |color| egui::TextFormat {
            font_id: FontId::new(24.0, egui::FontFamily::Name("display".into())),
            color,
            ..Default::default()
        };
        job.append("Desktop", 0.0, fmt(TEXT));
        job.append("Ark", 0.0, fmt(ACCENT));
        let galley = ui.painter().layout_job(job);

        let (rect, _) =
            ui.allocate_exact_size(vec2(ui.available_width(), logo), egui::Sense::hover());
        let total = logo + gap + galley.size().x;
        let x0 = rect.center().x - total * 0.5;
        paint_logo(
            ui.painter(),
            Rect::from_min_size(pos2(x0, rect.top()), vec2(logo, logo)),
        );
        ui.painter().galley(
            pos2(x0 + logo + gap, rect.center().y - galley.size().y * 0.5),
            galley,
            TEXT,
        );
    }

    pub(crate) fn pill_row<T: PartialEq + Copy>(
        ui: &mut egui::Ui,
        label: &str,
        value: &mut T,
        options: &[(T, &str)],
    ) {
        ui.label(kicker_job(label, 10.0, 2.5, KICKER_COL));
        ui.horizontal_wrapped(|ui| {
            // egui 0.34 sizes an idle unselected pill from inner_margin alone
            // (button_padding - inactive stroke width) but a hovered/selected
            // one from the full frame (net = exactly button_padding), so with
            // a 1px inactive stroke every pill grows 2px on hover and the row
            // shifts sideways. The inactive stroke is never painted for idle
            // pills anyway — zero it here so all states size identically.
            ui.visuals_mut().widgets.inactive.bg_stroke = Stroke::NONE;
            for (v, name) in options {
                ui.selectable_value(value, *v, *name);
            }
        });
    }
}
