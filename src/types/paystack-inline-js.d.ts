declare module '@paystack/inline-js' {
  export interface PaystackTransaction {
    reference: string;
  }
  export interface ResumeCallbacks {
    onSuccess?: (transaction: PaystackTransaction) => void;
    onCancel?: () => void;
    onError?: (error: unknown) => void;
  }
  export default class PaystackPop {
    resumeTransaction(accessCode: string, callbacks?: ResumeCallbacks): void;
  }
}
