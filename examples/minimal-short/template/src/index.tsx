import React from "react";
import { AbsoluteFill, Composition, registerRoot, useCurrentFrame, useVideoConfig } from "remotion";

interface Card {
  start_sec: number;
  end_sec: number;
  text: string;
  button_label?: string;
}

interface ShortProps {
  duration_sec: number;
  hook?: Card;
  scenes?: Card[];
  cta?: Card;
}

function Short({ hook, scenes = [], cta }: ShortProps) {
  const time = useCurrentFrame() / useVideoConfig().fps;
  const card = [hook, ...scenes, cta].find((item) => item && time >= item.start_sec && time < item.end_sec);

  return (
    <AbsoluteFill style={{
      background: "linear-gradient(145deg, #07151b, #142d39)",
      color: "#effcff",
      fontFamily: "system-ui, sans-serif",
      justifyContent: "center",
      padding: 100,
    }}>
      <div style={{ fontSize: 84, fontWeight: 750, lineHeight: 1.12, whiteSpace: "pre-line" }}>{card?.text}</div>
      {card?.button_label && (
        <div style={{ marginTop: 64, fontSize: 46, fontWeight: 600, color: "#7aebcb" }}>{card.button_label}</div>
      )}
    </AbsoluteFill>
  );
}

function Root() {
  return (
    <Composition
      id="Short-9x16"
      component={Short}
      defaultProps={{ duration_sec: 10 } as ShortProps}
      calculateMetadata={({ props }) => ({ durationInFrames: Math.max(1, Math.round(props.duration_sec * 30)) })}
      durationInFrames={300}
      fps={30}
      width={1080}
      height={1920}
    />
  );
}

registerRoot(Root);
