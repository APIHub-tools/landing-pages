// SUMIT client: the calls this service makes. Answers { data }, or { error } when SUMIT said no,
// or { error, unasked: true } when SUMIT gave no answer at all (not configured, unreachable, a technical error).

async function call(env, path, body) {
  const CompanyID = Number(env.SUMIT_COMPANY_ID);
  if (!CompanyID || !env.SUMIT_API_KEY) return { error: 'not_configured', unasked: true };
  const base = (env.SUMIT_BASE_URL || 'https://api.sumit.co.il').replace(/\/+$/, '');
  try {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ Credentials: { CompanyID, APIKey: env.SUMIT_API_KEY }, ...body }),
      signal: AbortSignal.timeout(30_000),
    });
    const answer = await res.json();
    const ok = answer.Status === 0 || String(answer.Status).startsWith('Success');
    if (ok) return { data: answer.Data };
    const error = String(answer.UserErrorMessage || answer.TechnicalErrorDetails || `status ${answer.Status}`).slice(0, 300);
    // Only a plain "no" about the request itself counts as an answer (SUMIT's status 1, a business error, with a
    // message for the user). A key SUMIT does not accept, a technical error or anything unclear is no answer.
    const answered = res.ok && answer.Status === 1 && answer.UserErrorMessage && !answer.TechnicalErrorDetails && !/credentials/i.test(answer.UserErrorMessage);
    return answered ? { error } : { error, unasked: true };
  } catch (e) {
    return { error: `sumit: ${e.message}`.slice(0, 300), unasked: true };
  }
}

// Opens a hosted payment page for one order; data.RedirectURL is where the buyer pays.
export function beginRedirect(env, { order, product, returnUrl, cancelUrl, ipnUrl }) {
  return call(env, '/billing/payments/beginredirect/', {
    // SearchMode 1 = None: always a new customer card, never touches an existing one.
    Customer: { Name: order.name, EmailAddress: order.email, Phone: order.phone, SearchMode: 1 },
    Items: [
      {
        Item: { Name: product.name, Description: null, ExternalIdentifier: order.product },
        Quantity: 1,
        UnitPrice: order.amount / 100,
        Currency: 0,
        Description: null,
      },
    ],
    VATIncluded: true,
    DocumentType: 1,
    DraftDocument: false,
    MaximumPayments: 1,
    RedirectURL: returnUrl,
    CancelRedirectURL: cancelUrl,
    IPNURL: ipnUrl,
    ExternalIdentifier: order.id,
    ExpirationHours: 2,
    Language: 0,
    DocumentDescription: `${product.name} · ${order.id}`,
    UpdateCustomerOnSuccess: true,
    PreventSavingPaymentMethod: true,
  });
}

// data.Payment is the payment as SUMIT knows it.
export const getPayment = (env, PaymentID) => call(env, '/billing/payments/get/', { PaymentID });

// The valid payments the company took between two moments, 1000 to a page: data.Payments, data.HasNextPage.
export const listPayments = (env, { from, to, start }) =>
  call(env, '/billing/payments/list/', { Date_From: from, Date_To: to, Valid: true, StartIndex: start });
