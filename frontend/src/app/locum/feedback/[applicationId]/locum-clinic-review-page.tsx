'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import Logo from '@/components/Logo';
import {
  locumApi,
  type ClinicReviewPayload,
  type ClinicReviewRating,
  type ClinicReviewSubmitBody,
  type ClinicReviewWorkAgain,
} from '@/lib/api';
import { useNextPageClientProps } from '@/lib/use-next-page-client-props';

const RATING_OPTIONS: { value: ClinicReviewRating; label: string }[] = [
  { value: 'EXCELLENT', label: 'Excellent' },
  { value: 'GOOD', label: 'Good' },
  { value: 'FAIR', label: 'Fair' },
  { value: 'POOR', label: 'Poor' },
  { value: 'NA', label: 'Not applicable' },
];

const WORK_AGAIN_OPTIONS: { value: ClinicReviewWorkAgain; label: string }[] = [
  { value: 'YES', label: 'Yes' },
  { value: 'MAYBE', label: 'Maybe, with reservations' },
  { value: 'NO', label: 'No' },
];

type FormState = {
  organization: ClinicReviewRating | '';
  facilities: ClinicReviewRating | '';
  staffSupport: ClinicReviewRating | '';
  postingAccuracy: ClinicReviewRating | '';
  workAgain: ClinicReviewWorkAgain | '';
  comments: string;
};

const EMPTY_FORM: FormState = {
  organization: '',
  facilities: '',
  staffSupport: '',
  postingAccuracy: '',
  workAgain: '',
  comments: '',
};

const pageFont = 'Outfit, Inter, system-ui, sans-serif';

function RadioGroup<T extends string>(props: {
  name: string;
  value: T | '';
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {props.options.map((opt) => {
        const id = `${props.name}-${opt.value}`;
        const checked = props.value === opt.value;
        return (
          <label
            key={opt.value}
            htmlFor={id}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              cursor: props.disabled ? 'default' : 'pointer',
              fontFamily: pageFont,
              fontSize: 15,
              color: '#0B0F1F',
              padding: '10px 12px',
              borderRadius: 8,
              border: checked ? '1px solid #1C32D2' : '1px solid #E5E7EB',
              background: checked ? '#F5F7FF' : '#fff',
            }}
          >
            <input
              id={id}
              type="radio"
              name={props.name}
              value={opt.value}
              checked={checked}
              disabled={props.disabled}
              onChange={() => props.onChange(opt.value)}
              style={{ width: 16, height: 16, accentColor: '#1C32D2' }}
            />
            {opt.label}
          </label>
        );
      })}
    </div>
  );
}

function QuestionBlock(props: {
  number: number;
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section style={{ padding: '22px 0', borderBottom: '1px solid #E8EAF0' }}>
      <h2
        style={{
          margin: '0 0 6px',
          fontFamily: pageFont,
          fontSize: 17,
          fontWeight: 650,
          color: '#0F2A7A',
        }}
      >
        {props.number}. {props.title}
      </h2>
      {props.hint ? (
        <p
          style={{
            margin: '0 0 14px',
            fontFamily: pageFont,
            fontSize: 14,
            color: '#5B6475',
            lineHeight: 1.5,
          }}
        >
          {props.hint}
        </p>
      ) : (
        <div style={{ height: 12 }} />
      )}
      {props.children}
    </section>
  );
}

function friendlyLoadError(err: unknown, hasToken: boolean): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (/unauthorized|401|invalid|expired/i.test(raw)) {
    return hasToken
      ? 'This review link is invalid or no longer works. Use the latest link from your LocumLink email.'
      : 'Open the Share your review button from your LocumLink email to load this form.';
  }
  if (/not found|404/i.test(raw)) {
    return 'This review link is not available. Open the link from your LocumLink email or notification after a placement ends.';
  }
  if (/server error|DATABASE|migration|API is running/i.test(raw)) {
    return 'We could not load this review form right now. Please try again in a few minutes.';
  }
  return raw || 'Unable to load review form.';
}

export default function LocumClinicReviewPage(props: {
  params?: Promise<Record<string, string | string[] | undefined>>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  useNextPageClientProps(props);
  const routeParams = useParams();
  const searchParams = useSearchParams();
  const applicationId = useMemo(() => {
    const raw = routeParams?.applicationId;
    return typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : '';
  }, [routeParams]);
  const accessToken = (searchParams.get('t') || '').trim();

  const [payload, setPayload] = useState<ClinicReviewPayload | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!applicationId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    if (!accessToken) {
      setError(
        'Open the Share your review button from your LocumLink email to load this form.',
      );
      setLoading(false);
      return;
    }
    void locumApi
      .getClinicReview(applicationId, accessToken)
      .then((data) => {
        if (cancelled) return;
        setPayload(data);
        if (data.answers) {
          setForm({
            organization: data.answers.organization,
            facilities: data.answers.facilities,
            staffSupport: data.answers.staffSupport,
            postingAccuracy: data.answers.postingAccuracy,
            workAgain: data.answers.workAgain,
            comments: data.answers.comments ?? '',
          });
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(friendlyLoadError(err, Boolean(accessToken)));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applicationId, accessToken]);

  const submitted = payload?.status === 'SUBMITTED';

  async function onSubmit() {
    if (!applicationId || !accessToken || submitted) return;
    const required: (keyof FormState)[] = [
      'organization',
      'facilities',
      'staffSupport',
      'postingAccuracy',
      'workAgain',
    ];
    for (const key of required) {
      if (!form[key]) {
        setError('Please answer all required questions before submitting.');
        return;
      }
    }
    setSubmitting(true);
    setError(null);
    try {
      const body: ClinicReviewSubmitBody = {
        organization: form.organization as ClinicReviewRating,
        facilities: form.facilities as ClinicReviewRating,
        staffSupport: form.staffSupport as ClinicReviewRating,
        postingAccuracy: form.postingAccuracy as ClinicReviewRating,
        workAgain: form.workAgain as ClinicReviewWorkAgain,
        comments: form.comments.trim() || undefined,
      };
      const next = await locumApi.submitClinicReview(
        applicationId,
        body,
        accessToken,
      );
      setPayload(next);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to submit review.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="public-page-root"
      style={{
        background:
          'linear-gradient(180deg, #EEF2FF 0%, #F7F8FC 28%, #F7F8FC 100%)',
        fontFamily: pageFont,
        color: '#0B0F1F',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 640,
          margin: '0 auto',
          padding: '28px 20px 56px',
          boxSizing: 'border-box',
        }}
      >
        <header style={{ marginBottom: 16 }}>
          <Logo size="md" />
        </header>

        <div
          style={{
            background: '#fff',
            border: '1px solid #E5E8F0',
            borderRadius: 16,
            padding: '28px 24px 32px',
            boxShadow: '0 10px 30px rgba(15, 42, 122, 0.06)',
          }}
        >
          <p
            style={{
              margin: '0 0 8px',
              fontSize: 12,
              fontWeight: 700,
              letterSpacing: '0.04em',
              textTransform: 'uppercase',
              color: '#38C6C6',
            }}
          >
            Confidential review
          </p>
          <h1
            style={{
              margin: '0 0 10px',
              fontSize: 26,
              fontWeight: 800,
              lineHeight: 1.25,
              color: '#0F2A7A',
            }}
          >
            How was your placement at the clinic?
          </h1>
          <p
            style={{
              margin: '0 0 8px',
              fontSize: 15,
              color: '#5B6475',
              lineHeight: 1.55,
            }}
          >
            About 2 minutes. Your answers stay private within LocumLink and are not
            shown as a public rating.
          </p>

          {loading ? (
            <p style={{ marginTop: 28, color: '#6B7280', fontSize: 14 }}>
              Loading review form…
            </p>
          ) : error && !payload ? (
            <p
              style={{
                marginTop: 24,
                marginBottom: 0,
                color: '#B91C1C',
                fontSize: 14,
                lineHeight: 1.5,
              }}
            >
              {error}
            </p>
          ) : submitted && payload ? (
            <div
              style={{
                marginTop: 24,
                padding: 20,
                background: '#F0FDF4',
                border: '1px solid #BBF7D0',
                borderRadius: 12,
              }}
            >
              <h2 style={{ margin: '0 0 8px', fontSize: 20, color: '#14532D' }}>
                Thank you
              </h2>
              <p style={{ margin: 0, fontSize: 15, color: '#166534', lineHeight: 1.55 }}>
                Your review of {payload.clinicName} has been submitted. It stays
                private within LocumLink.
              </p>
            </div>
          ) : payload ? (
            <>
              <div
                style={{
                  marginTop: 20,
                  marginBottom: 4,
                  padding: '14px 16px',
                  background: '#F5F7FB',
                  borderRadius: 10,
                  fontSize: 14,
                  lineHeight: 1.55,
                  color: '#374151',
                }}
              >
                <div>
                  <strong>Host clinic:</strong> {payload.clinicName}
                </div>
                <div>
                  <strong>Opportunity:</strong> {payload.jobTitle}
                </div>
                <div>
                  <strong>Coverage dates:</strong> {payload.coverageLabel}
                </div>
              </div>

              <QuestionBlock
                number={1}
                title="Clinic organization and onboarding"
                hint="Were you given the information and setup you needed to start smoothly?"
              >
                <RadioGroup
                  name="organization"
                  value={form.organization}
                  options={RATING_OPTIONS}
                  onChange={(v) => setForm((f) => ({ ...f, organization: v }))}
                />
              </QuestionBlock>

              <QuestionBlock
                number={2}
                title="Facilities and EMR readiness"
                hint="Were the clinic facilities and EMR access ready for you to work?"
              >
                <RadioGroup
                  name="facilities"
                  value={form.facilities}
                  options={RATING_OPTIONS}
                  onChange={(v) => setForm((f) => ({ ...f, facilities: v }))}
                />
              </QuestionBlock>

              <QuestionBlock
                number={3}
                title="Staff support"
                hint="How supportive were the clinic staff during your placement?"
              >
                <RadioGroup
                  name="staffSupport"
                  value={form.staffSupport}
                  options={RATING_OPTIONS}
                  onChange={(v) => setForm((f) => ({ ...f, staffSupport: v }))}
                />
              </QuestionBlock>

              <QuestionBlock
                number={4}
                title="Posting accuracy"
                hint="Did the work match what was advertised in the opportunity (dates, hours, responsibilities, pay)?"
              >
                <RadioGroup
                  name="postingAccuracy"
                  value={form.postingAccuracy}
                  options={RATING_OPTIONS}
                  onChange={(v) => setForm((f) => ({ ...f, postingAccuracy: v }))}
                />
              </QuestionBlock>

              <QuestionBlock number={5} title="Would you work at this clinic again?">
                <RadioGroup
                  name="workAgain"
                  value={form.workAgain}
                  options={WORK_AGAIN_OPTIONS}
                  onChange={(v) => setForm((f) => ({ ...f, workAgain: v }))}
                />
              </QuestionBlock>

              <QuestionBlock
                number={6}
                title="Additional Comments (Optional)"
                hint="Please provide specific examples where possible. Do not include patient-identifying information."
              >
                <textarea
                  value={form.comments}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, comments: e.target.value }))
                  }
                  rows={5}
                  maxLength={4000}
                  placeholder="Optional comments"
                  style={{
                    width: '100%',
                    boxSizing: 'border-box',
                    padding: 12,
                    borderRadius: 8,
                    border: '1px solid #D1D5DB',
                    fontFamily: pageFont,
                    fontSize: 14,
                    resize: 'vertical',
                  }}
                />
              </QuestionBlock>

              {error ? (
                <p style={{ margin: '16px 0 0', color: '#B91C1C', fontSize: 14 }}>
                  {error}
                </p>
              ) : null}

              <button
                type="button"
                disabled={submitting}
                onClick={() => void onSubmit()}
                style={{
                  marginTop: 28,
                  width: '100%',
                  cursor: submitting ? 'default' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '14px 20px',
                  border: 'none',
                  borderRadius: 10,
                  background: submitting
                    ? '#E5E7EB'
                    : 'linear-gradient(270deg,#3A65DB 0%,#0F2A7A 100%)',
                  color: submitting ? '#6B7280' : '#fff',
                  fontWeight: 700,
                  fontSize: 15,
                  fontFamily: pageFont,
                }}
              >
                {submitting ? 'Submitting…' : 'Submit Review'}
              </button>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
