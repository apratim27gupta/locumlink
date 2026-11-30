'use client';

import type { NextStep } from '@/lib/nextSteps';

/**
 * Compact, inline "What happens next?" panel shown within a single job or
 * application card. It is informational (no pop-ups) and its content is chosen
 * by the caller from the item's current status.
 */
export default function WhatHappensNextPanel({
  step,
  onNavigate,
}: {
  step: NextStep;
  onNavigate: (href: string) => void;
}) {
  return (
    <div
      style={{
        background: '#F5F7FF',
        border: '1px solid #E0E5F6',
        borderRadius: 8,
        padding: '12px 14px',
        marginTop: 12,
      }}
    >
      <div style={{ fontSize: 13, fontWeight: 700, color: '#0F1523', display: 'flex', gap: 6 }}>
        <span aria-hidden>{step.emoji}</span>
        <span>{step.heading}</span>
      </div>
      <div style={{ fontSize: 12, color: '#5A6478', marginTop: 4, lineHeight: 1.5 }}>
        {step.happened}
      </div>
      <div style={{ fontSize: 12, fontWeight: 700, color: '#3B4FD8', marginTop: 10 }}>
        What happens next?
      </div>
      <div style={{ fontSize: 12, color: '#374151', marginTop: 2, lineHeight: 1.5 }}>
        {step.next}
      </div>
      {step.links.length > 0 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 10 }}>
          {step.links.map((link) => (
            <a
              key={`${link.label}-${link.href}`}
              href={link.href}
              onClick={(e) => {
                e.preventDefault();
                onNavigate(link.href);
              }}
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: '#3B4FD8',
                textDecoration: 'none',
              }}
            >
              {link.label}
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}
