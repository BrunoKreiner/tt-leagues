import React from 'react';

const colorByRank = {
  1: '#fbbf24',
  2: '#d1d5db',
  3: '#cd7f32',
};

export default function MedalIcon({ rank, size = 32, className = '' }) {
  if (!rank || rank > 3) return null;
  const color = colorByRank[rank];

  return (
    <div
      className={`inline-flex items-center justify-center ${className}`}
      style={{ width: size, height: size }}
    >
      <span
        className="font-extrabold tabular-nums leading-none select-none"
        style={{ color, fontSize: Math.round(size * 0.7) }}
      >
        {rank}.
      </span>
    </div>
  );
}
