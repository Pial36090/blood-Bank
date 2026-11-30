(() => {
  const dateDaysAgo = days => {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - days);
    const pad = value => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  };
  const timestampDaysAgo = days =>
    new Date(Date.now() - days * 86400000).toISOString();
  const donor = (id, blood, city, daysAgo, available = true) => ({
    id: `demo-${id}`,
    name: `Demo Donor ${blood}`,
    blood,
    city,
    phone: "",
    contact: "",
    lastDonation: daysAgo === null ? null : dateDaysAgo(daysAgo),
    available,
    role: "donor",
    verified: true
  });

  window.VITALIS_DEMO_DATA = {
    donors: [
      donor("a-positive", "A+", "Dhaka", 120),
      donor("a-negative", "A-", "Chattogram", 35),
      donor("b-positive", "B+", "Dhaka", null),
      donor("b-negative", "B-", "Sylhet", 75),
      donor("o-positive", "O+", "Khulna", 160),
      donor("o-negative", "O-", "Rajshahi", 90),
      donor("ab-positive", "AB+", "Dhaka", 89),
      donor("ab-negative", "AB-", "Barishal", 125, false)
    ],
    requests: [
      {
        id: "demo-request-1",
        blood: "A-",
        city: "Dhaka",
        note: "Fictional demo request only. This is not a real patient or emergency.",
        status: "open",
        createdAt: timestampDaysAgo(1)
      },
      {
        id: "demo-request-2",
        blood: "O+",
        city: "Chattogram",
        note: "Fictional demo request only. Do not contact anyone based on this entry.",
        status: "open",
        createdAt: timestampDaysAgo(3)
      },
      {
        id: "demo-request-3",
        blood: "AB+",
        city: "Sylhet",
        note: "Fictional demo request only. For real emergencies, contact local services.",
        status: "open",
        createdAt: timestampDaysAgo(5)
      }
    ]
  };
})();
