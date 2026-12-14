import { Suspense } from 'react';
import LocumClinicReviewPage from './locum-clinic-review-page';

export default function Page() {
  return (
    <Suspense fallback={null}>
      <LocumClinicReviewPage />
    </Suspense>
  );
}
