import type { CSSProperties, ReactNode } from "react";
import s from "./Card.module.css";

export interface CardProps {
  /** Header row content. The row itself (52 tall, stroke at the bottom) belongs to the card. */
  header?: ReactNode;
  /** Padding of the header row, from design.pen: chat [0,12,0,20], right panel [0,12,0,16]. */
  headerStyle?: CSSProperties;
  children?: ReactNode;
  className?: string;
}

/** A column card of the window (chat, right panel). */
export function Card({ header, headerStyle, children, className }: CardProps) {
  return (
    <section className={[s.card, className].filter(Boolean).join(" ")} data-stroke="line">
      <div className={s.clip}>
        {header !== undefined && (
          <div className={s.header} style={headerStyle} data-stroke="line" data-edge="bottom">
            {header}
          </div>
        )}
        <div className={s.body}>{children}</div>
      </div>
    </section>
  );
}
