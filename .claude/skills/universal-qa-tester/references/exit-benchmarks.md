# Overall result: 90% benchmark and core functionality

Every report has an **Overall result** section. It has an exam-sheet style circle with the pass
percentage, "passed / executed" and PASSED or FAILED, plus one sentence that explains the verdict.

## The benchmark: 90%

Pass percentage = passed ÷ (passed + failed). Blocked cases and cases marked "not a bug" in the review
count as neither. There is one benchmark, 90%, for every module.

## Core functionality: the QA engineer decides

Claude never marks a case as core. On the review page (review-bugs.ts), the section "Core functionality:
your decision" lists every **failed** case, unticked, with its findings. The user ticks the failed cases that
are core functionality. apply-review.ts sets `"core": true` on those cases only.

| Pass percentage | Core failed cases ticked | Result and the sentence in the report |
|---|---|---|
| 90% or more | none | **PASSED**: "The run meets the 90% benchmark (x%) and no core functionality test case failed." |
| 90% or more | one or more | **FAILED**: "Overall failed because these core functionality test cases failed: TC_…. The run passed the basic benchmark (x% against 90%) but did not pass the core functionality." The failed core cases are also listed in a red box. |
| below 90% | any | **FAILED**: "Overall failed: x% is below the 90% benchmark." If core cases were ticked, it adds "Core functionality also failed: TC_…." |

The same verdict replaces the base report's "Overall:" line at the top, so the report never shows two
different verdicts.

## QA assessment bands

The report also shows the team's internal release criteria and highlights the band the run falls in. There
is no universally accepted industry-standard pass percentage for AI chatbots, and the report says so.

| Pass percentage | QA assessment |
|---|---|
| 95% or above | Good, subject to critical checks |
| 90–94% | Acceptable with known limitations |
| 80–89% | Needs improvement |
| Below 80% | Significant improvement required |

The band is an assessment, not the verdict. PASSED or FAILED still comes from the 90% benchmark and the
core functionality decision.

## In chat

Give the percentage, the verdict and its sentence exactly as the report states them, and the QA assessment band.
