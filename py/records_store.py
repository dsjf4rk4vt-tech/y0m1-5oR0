"""
問題記録(生成した問題をJSONファイルとして保存・読み込みする機能)。

このファイルはTkinter(画面表示)に一切依存しない。
ファイルの読み書きだけを行い、エラーはmessageboxを出さずに例外として
そのまま呼び出し元(main.py)に伝える。画面への通知はmain.py側の役目。

【記録形式 v2】
1問ごとの情報を「items」にまとめて持つ(正本)。
    {
      "format_version":2,
      "display_name":"20261207_101500",
      "created_at":"2026-12-07T10:15:00",
      "config":{...生成条件...},
      "tags":[],                      # グループ(タグ)用。今は空のまま保存するだけ
      "items":[                       # 1問ごとの情報(正本)
        {
          "terms":[91854,-238,...],   # 各項(引き算は負の数)
          "answer":148091,            # 答え
          "metrics":{...},            # 繰り上がり回数・マイナス通過回数など(problem_metrics参照)
          "relaxed":[],               # 条件を満たせず妥協した項目(なければ空)
          "playback_time":null,       # 再生時間(秒)。未再生はnull
          "memo":""                   # メモ
        }, ...
      ],
      # ↓従来の画面(main.py/result_window.py/pdf_export.py)がそのまま使えるように、
      #   itemsから毎回自動で作り直して書き込む「互換用の写し」。直接編集しない。
      "problems":[[項,...,"-----",答え],...],
      "playback_times":[...],
      "memos":[...]
    }

旧形式(itemsを持たず、problems/playback_times/memosだけの記録)は、
読み込み時にv2へ自動変換する(ファイル自体は、次に更新されたときにv2で書き直される)。
"""

import os
import json
from datetime import datetime

import problem_metrics


#PATH
BASE_DIR=os.path.dirname(os.path.abspath(__file__))
RECORDS_DIR=os.path.join(BASE_DIR,"records")
os.makedirs(RECORDS_DIR,exist_ok=True)

FORMAT_VERSION=2

#画面側は問題が最低でもこの数だけ並ぶ前提のため、足りない分を""で埋める
#(problem_generator.generate_problems()と同じ決まり)
MIN_PROBLEM_SLOTS=5

SUB_LABELS={1:"加算",0:"加減算",-1:"マイナス算"}


#==============================
# 形式の変換(従来形式 <-> v2)
#==============================

def _split_legacy_problem(problem):
    """従来形式の1問 [項,...,区切り線,答え] を、(項のリスト, 答え) に分ける。"""
    terms=[]
    for element in problem:
        if isinstance(element,str):
            break   #区切り線に達したら、そこから先は答え
        terms.append(element)
    answer=problem[-1] if problem and not isinstance(problem[-1],str) else None
    return terms,answer


def _measure_metrics(terms):
    """項のリストから指標を測定する。測定できない異常なデータなら空の辞書にする。"""
    try:
        return problem_metrics.analyze_problem(terms)
    except (TypeError,ValueError):
        return {}


def _build_item_from_legacy(problem,playback_time,memo):
    terms,answer=_split_legacy_problem(problem)
    return {
        "terms":terms,
        "answer":answer,
        "metrics":_measure_metrics(terms),
        "relaxed":[],
        "playback_time":playback_time,
        "memo":memo,
    }


def _build_legacy_problem(item,separator):
    return list(item["terms"])+[separator,item["answer"]]


def _build_legacy_views(record):
    """itemsから、従来の画面が使う problems / playback_times / memos を作り直す。"""
    config=record.get("config",{})
    digit_max=max(config.get("MAX",0),config.get("MIN",0))
    separator="-"*(digit_max+2)

    items=record["items"]
    problems=[_build_legacy_problem(item,separator) for item in items]
    playback_times=[item["playback_time"] for item in items]
    memos=[item["memo"] for item in items]

    #問題数が少ないときの空き枠(従来と同じ""埋め)
    for _ in range(MIN_PROBLEM_SLOTS-len(problems)):
        problems.append("")

    record["problems"]=problems
    record["playback_times"]=playback_times
    record["memos"]=memos


def _upgrade_to_v2(record):
    """旧形式の記録を、v2(itemsを持つ形式)に変換して返す。すでにv2なら何もしない。
    旧形式で足りない情報は次のように補う:
      指標 -> 項から測り直す / 妥協情報 -> なし /
      再生時間・メモ -> 旧形式の配列から引き継ぐ。"""
    if isinstance(record.get("items"),list):
        return record

    legacy_problems=record.get("problems",[])
    playback_times=record.get("playback_times")
    memos=record.get("memos")
    if not isinstance(playback_times,list):
        playback_times=[]
    if not isinstance(memos,list):
        memos=[]

    items=[]
    for index,problem in enumerate(legacy_problems):
        if problem=="" or not isinstance(problem,list):
            continue   #空き枠(""埋め)は項目にしない
        playback_time=playback_times[index] if index<len(playback_times) else None
        memo=memos[index] if index<len(memos) else ""
        items.append(_build_item_from_legacy(problem,playback_time,memo))

    #さらに古い形式(記録全体で1つだけのmemo)は、捨てずに記録全体のメモとして残す
    old_whole_memo=record.pop("memo",None)
    if isinstance(old_whole_memo,str) and old_whole_memo:
        record["note"]=old_whole_memo

    record["items"]=items
    record["format_version"]=FORMAT_VERSION
    record.setdefault("tags",[])
    _build_legacy_views(record)
    return record


#==============================
# ファイルの読み書き(内部用)
#==============================

def _read_record(filepath):
    """記録ファイルを読み、v2形式にそろえて返す。失敗した場合は例外がそのまま送出される。"""
    with open(filepath,"r",encoding="utf-8") as f:
        record=json.load(f)
    return _upgrade_to_v2(record)


def _write_record(filepath,record):
    """記録をファイルへ書く。互換用の写しをitemsから作り直してから書き込む。
    書き込み途中で失敗しても元のファイルが壊れないよう、
    一時ファイルに書いてから置き換える。"""
    _build_legacy_views(record)
    temp_path=filepath+".tmp"
    with open(temp_path,"w",encoding="utf-8") as f:
        json.dump(record,f,ensure_ascii=False,indent=2)
    os.replace(temp_path,filepath)


def _unused_record_path(base_name):
    """records/内で、まだ使われていないファイルのパスを返す。
    同じ名前のファイルがあれば、_2、_3…を付けて重ならないようにする
    (同じ秒に2回生成したときや、記録を読み込んだときに、既存の記録を上書きしないため)。"""
    filepath=os.path.join(RECORDS_DIR,f"{base_name}.json")
    suffix=2
    while os.path.exists(filepath):
        filepath=os.path.join(RECORDS_DIR,f"{base_name}_{suffix}.json")
        suffix+=1
    return filepath


#==============================
# 公開API(main.pyから呼ばれる)
#==============================

def save_record(config,data,details=None):
    """1回の生成結果をJSONファイル(v2形式)として保存し、保存先のパスを返す。
    保存に失敗した場合はOSErrorがそのまま送出される。

    data: 従来形式の問題リスト(必須)
    details: problem_generator.generate_problem_details()の結果(任意)。
             渡された場合は、その指標・妥協情報をそのまま保存する。
             渡されない場合は、dataの項から指標を測り直す(妥協情報は空になる)。

    再生時間・メモは、空の状態で保存し、あとから
    update_playback_time / update_memoで書き足していく。"""
    now=datetime.now()
    ts=now.strftime("%Y%m%d_%H%M%S")
    filepath=_unused_record_path(ts)

    items=[]
    real_problems=[problem for problem in data if problem!=""]
    for index,problem in enumerate(real_problems):
        item=_build_item_from_legacy(problem,None,"")
        if details is not None and index<len(details):
            detail=details[index]
            item["metrics"]=detail.get("metrics",item["metrics"])
            item["relaxed"]=list(detail.get("relaxed",[]))
        items.append(item)

    record={
        "format_version":FORMAT_VERSION,
        "display_name":ts,
        "created_at":now.isoformat(timespec="seconds"),
        "config":config,
        "tags":[],
        "items":items,
    }
    _write_record(filepath,record)
    return filepath


def import_record(record,preferred_name):
    """ほかの場所から持ってきた記録(辞書)を、records/に新しいファイルとして保存し、
    保存先のパスを返す。旧形式ならv2に変換してから保存する。
    preferred_nameはファイル名の候補(拡張子なし)。同じ名前があれば_2などを付ける。
    記録として読めない形ならValueErrorを送出する。"""
    if not isinstance(record,dict) or not isinstance(record.get("config"),dict):
        raise ValueError("記録の形式ではありません(作問条件がありません)")
    record=_upgrade_to_v2(record)
    if not record["items"]:
        raise ValueError("問題が1つも入っていません")

    safe_name="".join(ch for ch in preferred_name if ch.isalnum() or ch in "_-") or "imported"
    filepath=_unused_record_path(safe_name)
    _write_record(filepath,record)
    return filepath


def _average(values):
    """Noneを除いた平均。1つも無ければNone。"""
    real_values=[v for v in values if v is not None]
    if not real_values:
        return None
    return sum(real_values)/len(real_values)


#既定から変えた作問条件を短く書くときの言葉(describe_conditions()で使う)
CARRY_LEVEL_LABELS={"low":"少","mid":"中","high":"多"}


def describe_conditions(config):
    """作問条件のうち、既定から変えたものだけを短い文字にする(何も変えていなければ空文字)。
    既定値はproblem_generator.DEFAULT_CONFIG_VALUESと同じ。モードによって使われない条件は書かない。
    例: "引き算30% 繰上:多 正→負2回以上" """
    sub=config.get("SUB")
    parts=[]
    if sub in (0,-1):
        ratio=config.get("NEGATIVE_RATIO")
        if ratio is not None:
            parts.append(f"引き算{ratio}%")
        else:
            auto_low=config.get("AUTO_NEGATIVE_RATIO_MIN",20)
            auto_high=config.get("AUTO_NEGATIVE_RATIO_MAX",40)
            if (auto_low,auto_high)!=(20,40):
                parts.append(f"引き算{auto_low}~{auto_high}%")
        run=config.get("MAX_CONSECUTIVE_NEGATIVES")
        if run not in (None,2):
            parts.append(f"引き算連続{run}口まで")
        if config.get("ALLOW_NEGATIVE_LAST"):
            parts.append("末尾引き算可")
    if sub==-1:
        if config.get("ALLOW_NEGATIVE_FIRST"):
            parts.append("先頭引き算可")
        low=config.get("CROSSINGS_MIN")
        high=config.get("CROSSINGS_MAX")
        if (low is not None and low!=1) or high is not None:
            low=1 if low is None else low
            if high is None:
                parts.append(f"正→負{low}回以上")
            elif high==low:
                parts.append(f"正→負{low}回")
            else:
                parts.append(f"正→負{low}~{high}回")
        sign=config.get("FINAL_SIGN")
        if sign in ("positive","negative"):
            parts.append("答え正" if sign=="positive" else "答え負")
    level=config.get("CARRY_LEVEL")
    if level in CARRY_LEVEL_LABELS:
        parts.append(f"繰上:{CARRY_LEVEL_LABELS[level]}")
    if config.get("DIGIT_COVERAGE")=="ends":
        parts.append("桁:最小と最大のみ保証")
    if config.get("LEADING_DIGIT_BY_LENGTH") is False:
        parts.append("先頭数字:同桁の重複可")
    if config.get("LEADING_DIGIT_AVOID_PREVIOUS") is False:
        parts.append("先頭数字:直前との重複可")
    if config.get("CROSS_TERM_DIGIT_RULE") is False:
        parts.append("項またぎの並び制限なし")
    if config.get("SAME_DIGIT_MODE")=="loose":
        parts.append("同じ数字:できるだけ")
    cap=config.get("SAME_DIGIT_CAP")
    if cap is not None:
        parts.append(f"同じ数字{cap}回まで")
    elif config.get("SAME_DIGIT_MARGIN") not in (None,3):
        parts.append(f"同じ数字の余裕{config['SAME_DIGIT_MARGIN']}")
    if config.get("ALLOW_RELAXED") is False:
        parts.append("妥協なし")
    seconds=config.get("TIME_LIMIT_SECONDS")
    if seconds not in (None,3,3.0):
        parts.append(f"制限{seconds:g}秒")
    return " ".join(parts)


def _build_summary(filepath,record):
    """記録1件から、一覧表示・検索に使う軽い要約情報を作る
    (問題の本体は含めない)。旧形式の記録も、v2に変換した上で要約する。"""
    record=_upgrade_to_v2(record)
    cfg=record.get("config",{})
    items=record["items"]
    sub_label=SUB_LABELS.get(cfg.get("SUB"),"?")
    text=(
        f"{cfg.get('MIN','?')}~{cfg.get('MAX','?')}桁 "
        f"{cfg.get('UNIT','?')}口 {cfg.get('NUM','?')}問 {sub_label}"
    )
    conditions=describe_conditions(cfg)
    if conditions:
        text+=" "+conditions

    metrics_list=[item.get("metrics",{}) for item in items]
    return {
        "filepath":filepath,
        "record_id":os.path.basename(filepath),
        "display_name":record.get("display_name",os.path.basename(filepath)),
        "created_at":record.get("created_at",""),
        "summary":text,
        "tags":list(record.get("tags",[])),
        "digit_min":cfg.get("MIN"),
        "digit_max":cfg.get("MAX"),
        "unit":cfg.get("UNIT"),
        "num":cfg.get("NUM"),
        "sub":cfg.get("SUB"),
        "memo_text":" ".join(item["memo"] for item in items if item["memo"]),
        "played_count":sum(1 for item in items if item["playback_time"] is not None),
        "relaxed_count":sum(1 for item in items if item["relaxed"]),
        "carry_average":_average([m.get("carry_count") for m in metrics_list]),
        "crossings_average":_average([m.get("negative_crossings") for m in metrics_list]),
    }


#一覧の更新のたびに全ファイルを読み直さないための記憶(検索欄の入力ごとに呼ばれるため)。
#ファイルの更新日時・大きさが変わっていなければ、前回の要約をそのまま使う。
_SUMMARY_CACHE={}


def load_records():
    """records/内のJSONを新しい順に読み込み、一覧表示・検索用の要約情報を返す。
    壊れたファイルがあっても、そのファイルだけスキップして続行する。"""
    records=[]
    if not os.path.isdir(RECORDS_DIR):
        return records

    existing_paths=set()
    for filename in os.listdir(RECORDS_DIR):
        if not filename.endswith(".json"):
            continue
        filepath=os.path.join(RECORDS_DIR,filename)
        existing_paths.add(filepath)
        try:
            stat=os.stat(filepath)
            file_stamp=(stat.st_mtime_ns,stat.st_size)
            cached=_SUMMARY_CACHE.get(filepath)
            if cached is not None and cached[0]==file_stamp:
                records.append(cached[1])
                continue
            with open(filepath,"r",encoding="utf-8") as f:
                record=json.load(f)
            summary=_build_summary(filepath,record)
        except (OSError,json.JSONDecodeError,KeyError,TypeError,AttributeError):
            continue
        _SUMMARY_CACHE[filepath]=(file_stamp,summary)
        records.append(summary)

    #削除されたファイルの記憶を捨てる
    for cached_path in list(_SUMMARY_CACHE):
        if cached_path not in existing_paths:
            del _SUMMARY_CACHE[cached_path]

    records.sort(key=lambda r:r["created_at"],reverse=True)
    return records


def parse_tags(tags_text):
    """「算数,9月、宿題」のような入力文字列を、重複・空白を除いたタグのリストにする
    (区切りは半角/全角のカンマ・読点)。すでにリストなら整形だけ行う。"""
    if isinstance(tags_text,str):
        for separator in ("、","，"):
            tags_text=tags_text.replace(separator,",")
        raw_tags=tags_text.split(",")
    else:
        raw_tags=list(tags_text)

    tags=[]
    for raw_tag in raw_tags:
        tag=str(raw_tag).strip()
        if tag and tag not in tags:
            tags.append(tag)
    return tags


def set_tags(filepath,tags):
    """記録のタグ(グループ)を、渡されたもので置き換える。
    失敗した場合はOSErrorがそのまま送出される。"""
    record=_read_record(filepath)
    record["tags"]=parse_tags(tags)
    _write_record(filepath,record)


def item_to_legacy_problem(item,config):
    """v2の1問(item)を、従来形式 [項,...,区切り線,答え] に直す
    (お気に入りの問題を、従来の画面・PDF出力でそのまま使うため)。"""
    digit_max=max(config.get("MAX",0),config.get("MIN",0))
    return _build_legacy_problem(item,"-"*(digit_max+2))


def load_full_record(filepath):
    """記録1件をまるごと読み込む(旧形式ならv2へ変換して返す)。
    戻り値には、v2の正本(items)と、従来の画面が使う
    problems / playback_times / memos の両方が入っている。
    失敗した場合は例外がそのまま送出される。"""
    return _read_record(filepath)


def rename_record(filepath,new_name):
    """記録の表示名を変更する。失敗した場合はOSErrorがそのまま送出される。"""
    record=_read_record(filepath)
    record["display_name"]=new_name
    _write_record(filepath,record)


def delete_record(filepath):
    """記録ファイルを削除する。失敗した場合はOSErrorがそのまま送出される。"""
    os.remove(filepath)


def restore_record(filepath,text):
    """削除した記録を、元のファイル名・元の中身(text)のまま戻す(「元に戻す」用)。

    同じ名前の記録があるかはos.listdir()で調べ、書き込みは一時ファイル経由にする。
    ブラウザの中のPython(Pyodide)では、一度でも書き換えた(os.replaceした)ファイルを消すと、
    フォルダの一覧からは消えるのに、os.path.exists()はTrueのままになる。そのまま
    open(filepath,"w")で書くと一覧に出ない場所へ書かれ、記録が戻らない。"""
    if os.path.basename(filepath) in os.listdir(RECORDS_DIR):
        raise ValueError("同じ名前の記録がすでにあります")
    temp_path=filepath+".tmp"
    with open(temp_path,"w",encoding="utf-8") as f:
        f.write(text)
    os.replace(temp_path,filepath)


def update_playback_time(filepath,problem_index,seconds):
    """記録内の特定の問題(problem_index番目)に、再生にかかった秒数を記録する。
    旧形式の記録を開いた場合も、ここで初めて書き込まれた時点でv2に書き直される。
    失敗した場合はOSErrorがそのまま送出される。"""
    record=_read_record(filepath)
    items=record["items"]
    if 0<=problem_index<len(items):
        items[problem_index]["playback_time"]=seconds
    _write_record(filepath,record)


def update_memo(filepath,problem_index,memo_text):
    """記録内の特定の問題(problem_index番目)のメモを更新する。
    旧形式の記録を開いた場合も、ここで初めて書き込まれた時点でv2に書き直される。
    失敗した場合はOSErrorがそのまま送出される。"""
    record=_read_record(filepath)
    items=record["items"]
    if 0<=problem_index<len(items):
        items[problem_index]["memo"]=memo_text
    _write_record(filepath,record)
